"""Zero-dependency VOD HLS downloader with optional local-only ffmpeg remux.

Zero third-party dependencies (Python 3.9+ standard library only).
Security invariants:
- BOTH `builtin` and `ffmpeg` engines fetch every manifest, `#EXT-X-MAP` init
  segment, and non-gap media segment exclusively through SafeHTTPFetcher (zero Cookie,
  anti-SSRF, per-hop DNS IP pinning, no HTTPS->HTTP downgrade, standard ports,
  narrow Referer). No external downloader binary is ever handed remote URLs.
- Shared atomic byte-budget accounting across concurrent segment workers ensures
  total bytes in flight + written NEVER exceed `max_bytes` (no 8x multiplier),
  and deterministically propagates `SizeLimitExceededError`.
- `ffmpeg` engine NEVER passes remote URLs to ffmpeg; it only remuxes already-fetched
  jailed local files using `-protocol_whitelist file` with sanitized subprocess env
  (stripping `DOKITOOL_API_TOKEN` / `DOKITOOL_OWNER_TOKEN`).
- Fail-closed rejections: live playlists without `#EXT-X-ENDLIST`, encrypted streams
  (`#EXT-X-KEY` with METHOD != NONE), external `#EXT-X-MEDIA` AUDIO renditions
  (order-independent two-pass detection), oversized manifests (> 2 MiB), > 4096 segments,
  and invalid/short `#EXT-X-BYTERANGE` responses.
- Passive format honesty: raw MPEG-TS segments save as `.ts` in `builtin` mode and are
  never mislabeled `.mp4` without remuxing; ID3v2-prefixed ADTS AAC segments are
  accurately detected as `.aac`.
"""
from __future__ import annotations

from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import http.client
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import threading
from typing import Any, Callable, Iterator, Sequence
import urllib.error
import urllib.parse

if __package__:
    from .chunked_downloader import parse_content_range
    from .http_transport import SafeHTTPFetcher, _lower_headers
    from .security import (
        BudgetYieldError,
        HTTPStatusError,
        MAX_MEDIA_BYTES,
        STREAM_CHUNK_BYTES,
        SecurityError,
        SizeLimitExceededError,
        redact_sensitive,
        resolve_jailed_path,
        sanitize_filename_stem,
    )
else:
    from chunked_downloader import parse_content_range
    from http_transport import SafeHTTPFetcher, _lower_headers
    from security import (
        BudgetYieldError,
        HTTPStatusError,
        MAX_MEDIA_BYTES,
        STREAM_CHUNK_BYTES,
        SecurityError,
        SizeLimitExceededError,
        redact_sensitive,
        resolve_jailed_path,
        sanitize_filename_stem,
    )

MAX_HLS_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_HLS_SEGMENTS = 4096
MAX_HLS_CONCURRENCY = 8
VALID_HLS_ENGINES: tuple[str, ...] = ("builtin", "ffmpeg")

_ATTR_RE = re.compile(r'([A-Z0-9-]+)=("([^"]*)"|[^,]*)')
_BYTERANGE_RE = re.compile(r"^(\d+)(?:@(\d+))?$")


class HLSDownloadError(RuntimeError):
    """Raised when an HLS playlist or segment download fails or is unsupported."""


class HLSDownloadExpiredError(HLSDownloadError):
    """Raised when an HLS manifest or segment returns HTTP 403/410."""


@dataclass(frozen=True)
class HLSSegment:
    index: int
    url: str
    byte_range: tuple[int, int] | None  # (start, end_inclusive)
    is_init: bool = False


@dataclass(frozen=True)
class ParsedMediaPlaylist:
    init_segment: HLSSegment | None
    segments: tuple[HLSSegment, ...]
    has_discontinuity: bool


class _SharedByteBudget:
    """Thread-safe cumulative byte cap with immediate cooperative cancellation."""

    def __init__(self, max_bytes: int, *, parent_budget: Any | None = None) -> None:
        self.max_bytes = max(0, int(max_bytes))
        self.used = 0
        self._parent_budget = parent_budget
        self._parent_reserved = 0
        self._lock = threading.Lock()
        self.cancel_event = threading.Event()
        self.exceeded = False
        self.yielded = False

    def mark_exceeded(self) -> None:
        with self._lock:
            self.exceeded = True
            self.cancel_event.set()

    def check_canceled(self) -> None:
        if self._parent_budget is not None:
            try:
                self._parent_budget.check_preempted()
            except BudgetYieldError:
                with self._lock:
                    self.yielded = True
                    self.cancel_event.set()
                raise
        if not self.cancel_event.is_set():
            return
        with self._lock:
            if self.yielded:
                raise BudgetYieldError("Yielding HLS budget to higher-priority item")
            if self.exceeded:
                raise SizeLimitExceededError(f"HLS stream exceeded {self.max_bytes} byte limit")
        raise HLSDownloadError("HLS download canceled")

    def reserve(self, n: int) -> None:
        with self._lock:
            if self.yielded:
                raise BudgetYieldError("Yielding HLS budget to higher-priority item")
            if self.exceeded:
                raise SizeLimitExceededError(f"HLS stream exceeded {self.max_bytes} byte limit")
            if self.cancel_event.is_set():
                raise HLSDownloadError("HLS download canceled")
            if self.used + n > self.max_bytes:
                self.exceeded = True
                self.cancel_event.set()
                raise SizeLimitExceededError(f"HLS stream exceeded {self.max_bytes} byte limit")
            self.used += n
        if self._parent_budget is not None and n > 0:
            try:
                self._parent_budget.reserve(n)
            except SizeLimitExceededError:
                with self._lock:
                    self.used = max(0, self.used - n)
                    self.exceeded = True
                    self.cancel_event.set()
                raise
            except BudgetYieldError:
                with self._lock:
                    self.used = max(0, self.used - n)
                    self.yielded = True
                    self.cancel_event.set()
                raise
            with self._lock:
                self._parent_reserved += n

    def release_parent(self) -> None:
        if self._parent_budget is None:
            return
        with self._lock:
            to_release = self._parent_reserved
            self._parent_reserved = 0
        if to_release > 0:
            self._parent_budget.release(to_release)

    def remaining(self) -> int:
        with self._lock:
            local_rem = max(0, self.max_bytes - self.used)
        if self._parent_budget is not None:
            return min(local_rem, self._parent_budget._parent.remaining_committed())
        return local_rem


def sanitized_subprocess_env(*, strip_proxy: bool = False) -> dict[str, str]:
    """Return a copy of os.environ with DokiTool API tokens (and optionally proxy vars) stripped."""
    blocked = {"DOKITOOL_API_TOKEN", "DOKITOOL_OWNER_TOKEN"}
    if strip_proxy:
        blocked |= {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"}
    return {k: v for k, v in os.environ.items() if k not in blocked}


def _parse_attr_list(raw: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for match in _ATTR_RE.finditer(raw):
        key = match.group(1).strip().upper()
        val = match.group(3) if match.group(3) is not None else match.group(2).strip()
        attrs[key] = val
    return attrs


def _parse_byterange(raw: str, prev_end_exclusive: int | None) -> tuple[int, int]:
    m = _BYTERANGE_RE.match((raw or "").strip())
    if not m:
        raise HLSDownloadError(f"Invalid #EXT-X-BYTERANGE value: {raw!r}")
    length = int(m.group(1))
    if length <= 0:
        raise HLSDownloadError("Non-positive #EXT-X-BYTERANGE length")
    if m.group(2) is not None:
        start = int(m.group(2))
    else:
        if prev_end_exclusive is None:
            raise HLSDownloadError("#EXT-X-BYTERANGE omitted offset without prior byte range")
        start = prev_end_exclusive
    return start, start + length - 1


def _resolve_hls_child_url(base_url: str, child_uri: str) -> str:
    """Resolve an HLS child URI against base_url while forbidding HTTPS->HTTP downgrade."""
    resolved = urllib.parse.urljoin(base_url, child_uri)
    base_scheme = urllib.parse.urlsplit(base_url).scheme.lower()
    child_scheme = urllib.parse.urlsplit(resolved).scheme.lower()
    if child_scheme not in ("http", "https"):
        raise SecurityError(f"Unsupported HLS child URL scheme: {child_scheme or '<empty>'}")
    if base_scheme == "https" and child_scheme != "https":
        raise SecurityError("Refusing HTTPS-to-HTTP HLS playlist downgrade")
    return resolved


def parse_master_playlist_best_uri(text: str, base_url: str) -> str | None:
    """If text is an HLS master playlist, return the highest-bandwidth stream URI.

    Performs two-pass parsing so `#EXT-X-MEDIA:TYPE=AUDIO,URI=...` is detected
    regardless of whether it appears before or after `#EXT-X-STREAM-INF`.
    """
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines or not lines[0].startswith("#EXTM3U"):
        raise HLSDownloadError("Invalid HLS playlist: missing #EXTM3U header")

    # Pass 1: reject encrypted session keys fail-closed and collect external AUDIO rendition GROUP-IDs
    external_audio_groups: set[str] = set()
    has_any_external_audio = False
    for line in lines[1:]:
        if line.startswith("#EXT-X-SESSION-KEY:"):
            attrs = _parse_attr_list(line.split(":", 1)[1])
            method = attrs.get("METHOD", "").upper()
            if method != "NONE":
                raise HLSDownloadError(
                    f"Encrypted or malformed HLS stream (#EXT-X-SESSION-KEY METHOD={method or '<missing>'}) is not supported"
                )
            continue
        if line.startswith("#EXT-X-MEDIA:"):
            attrs = _parse_attr_list(line.split(":", 1)[1])
            if attrs.get("TYPE", "").upper() == "AUDIO" and attrs.get("URI"):
                has_any_external_audio = True
                gid = attrs.get("GROUP-ID", "").strip()
                if gid:
                    external_audio_groups.add(gid)

    # Pass 2: parse stream variants
    candidates: list[tuple[int, str, str]] = []
    pending_bw: int | None = None
    pending_audio_group = ""
    for line in lines[1:]:
        if line.startswith("#EXT-X-STREAM-INF:"):
            attrs = _parse_attr_list(line.split(":", 1)[1])
            try:
                pending_bw = int(attrs.get("BANDWIDTH", "0"))
            except ValueError:
                pending_bw = 0
            pending_audio_group = attrs.get("AUDIO", "").strip()
        elif not line.startswith("#") and pending_bw is not None:
            candidates.append((pending_bw, urllib.parse.urljoin(base_url, line), pending_audio_group))
            pending_bw = None
            pending_audio_group = ""

    if not candidates:
        return None
    candidates.sort(key=lambda item: item[0], reverse=True)
    _bw, best_uri, audio_group = candidates[0]
    if audio_group and (audio_group in external_audio_groups or has_any_external_audio):
        raise HLSDownloadError(
            "Multi-track master HLS with separate external AUDIO rendition is not supported in single-stream mode"
        )
    return _resolve_hls_child_url(base_url, best_uri)


def parse_vod_media_playlist(text: str, base_url: str) -> ParsedMediaPlaylist:
    """Strictly parse a single-rendition VOD HLS media playlist (fail-closed on live/encrypted)."""
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines or not lines[0].startswith("#EXTM3U"):
        raise HLSDownloadError("Invalid HLS playlist: missing #EXTM3U header")

    has_endlist = False
    has_discontinuity = False
    init_seg: HLSSegment | None = None
    segments: list[HLSSegment] = []
    pending_byterange: tuple[int, int] | None = None
    last_end_by_url: dict[str, int] = {}
    saw_extinf = False
    pending_gap = False
    segment_count = 0

    for line in lines[1:]:
        if line == "#EXT-X-ENDLIST":
            has_endlist = True
            continue
        if line == "#EXT-X-DISCONTINUITY":
            has_discontinuity = True
            continue
        if line.startswith("#EXT-X-KEY:") or line.startswith("#EXT-X-SESSION-KEY:"):
            tag = line.split(":", 1)[0]
            attrs = _parse_attr_list(line.split(":", 1)[1])
            method = attrs.get("METHOD", "").upper()
            if method != "NONE":
                raise HLSDownloadError(
                    f"Encrypted or malformed HLS stream ({tag} METHOD={method or '<missing>'}) is not supported"
                )
            continue
        if line.startswith("#EXT-X-MAP:"):
            if init_seg is not None:
                raise HLSDownloadError("Multiple #EXT-X-MAP init segments are not supported")
            attrs = _parse_attr_list(line.split(":", 1)[1])
            uri = attrs.get("URI", "").strip()
            if not uri:
                raise HLSDownloadError("#EXT-X-MAP missing URI")
            abs_uri = _resolve_hls_child_url(base_url, uri)
            br: tuple[int, int] | None = None
            if "BYTERANGE" in attrs:
                br = _parse_byterange(attrs["BYTERANGE"], None)
            init_seg = HLSSegment(index=-1, url=abs_uri, byte_range=br, is_init=True)
            continue
        if line.startswith("#EXT-X-BYTERANGE:"):
            raw_br = line.split(":", 1)[1].strip()
            m = _BYTERANGE_RE.match(raw_br)
            if not m:
                raise HLSDownloadError(f"Invalid #EXT-X-BYTERANGE: {raw_br!r}")
            br_len = int(m.group(1))
            if br_len <= 0:
                raise HLSDownloadError("Non-positive #EXT-X-BYTERANGE length")
            pending_byterange = (br_len, int(m.group(2)) if m.group(2) is not None else -1)
            continue
        if line == "#EXT-X-GAP":
            pending_gap = True
            continue
        if line.startswith("#EXTINF:"):
            if saw_extinf:
                raise HLSDownloadError("HLS segment missing URI")
            saw_extinf = True
            continue
        if line.startswith("#"):
            continue
        if not saw_extinf:
            raise HLSDownloadError("HLS media URI missing #EXTINF")

        abs_url = _resolve_hls_child_url(base_url, line)
        seg_br: tuple[int, int] | None = None
        if pending_byterange is not None:
            length, opt_start = pending_byterange
            if opt_start >= 0:
                start = opt_start
            else:
                prev_end = last_end_by_url.get(abs_url)
                if prev_end is None:
                    raise HLSDownloadError("#EXT-X-BYTERANGE omitted offset without prior range for URI")
                start = prev_end
            seg_br = (start, start + length - 1)
            last_end_by_url[abs_url] = start + length
            pending_byterange = None

        # GAP belongs to exactly one URI. It advances implicit byte offsets and
        # counts toward the playlist limit, but must not be requested.
        segment_count += 1
        if segment_count > MAX_HLS_SEGMENTS:
            raise HLSDownloadError(f"HLS playlist exceeds {MAX_HLS_SEGMENTS} segment safety limit")
        if not pending_gap:
            segments.append(HLSSegment(index=segment_count - 1, url=abs_url, byte_range=seg_br))
        pending_gap = False
        saw_extinf = False

    if not has_endlist:
        raise HLSDownloadError("Live HLS streams without #EXT-X-ENDLIST are not supported")
    if saw_extinf or pending_gap or pending_byterange is not None:
        raise HLSDownloadError("HLS segment missing URI")
    if not segments:
        raise HLSDownloadError("HLS playlist contains no media segments")
    return ParsedMediaPlaylist(
        init_segment=init_seg,
        segments=tuple(segments),
        has_discontinuity=has_discontinuity,
    )


# Maps and media can both start with padding or auxiliary boxes. Use the
# same evidence for either, even if a bad map looks like plain text.
_FMP4_BOX_TYPES = frozenset({
    b"ftyp", b"moov", b"styp", b"sidx", b"moof", b"mdat", b"prft", b"emsg",
    b"free", b"skip", b"wide", b"uuid",
})


def _check_sidx_extent(data: bytes, start: int, end: int) -> None:
    """Bounds-check an ISO BMFF SegmentIndexBox in a standalone media resource."""
    if end - start < 12 or data[start] not in (0, 1):
        raise HLSDownloadError("Invalid HLS fMP4 segment index")
    # FullBox, reference_ID, timescale, earliest_presentation_time, first_offset.
    width = 8 if data[start] == 1 else 4
    offset_pos = start + 12 + width
    entries = offset_pos + width + 4  # reserved and reference_count
    if entries > end:
        raise HLSDownloadError("Truncated HLS fMP4 segment index")
    count = int.from_bytes(data[entries - 2:entries], "big")
    if entries + count * 12 > end:
        raise HLSDownloadError("Truncated HLS fMP4 segment references")
    # first_offset is relative to the end of this index. Track indexes can
    # cover the same bytes, so validate each independently, never sum tracks.
    extent = end + int.from_bytes(data[offset_pos:offset_pos + width], "big")
    for pos in range(entries, entries + count * 12, 12):
        extent += int.from_bytes(data[pos:pos + 4], "big") & 0x7fffffff
        if extent > len(data):
            raise HLSDownloadError("Truncated HLS fMP4 indexed media")


def _fmp4_boxes(data: bytes, pos: int, end: int) -> Iterator[tuple[bytes, int, int, int]]:
    """Yield kind, box start, payload start and exclusive end, bounded by the parent."""
    while pos < end:
        remaining = end - pos
        if remaining < 8:
            raise HLSDownloadError("Incomplete HLS fMP4 box header")
        size = int.from_bytes(data[pos:pos + 4], "big")
        kind = data[pos + 4:pos + 8]
        header = 8
        if size == 1:
            header = 16
            size = int.from_bytes(data[pos + 8:pos + 16], "big")
        elif size == 0:
            size = remaining
        if not header <= size <= remaining:
            raise HLSDownloadError("Invalid or truncated HLS fMP4 box")
        yield kind, pos, pos + header, pos + size
        pos += size


def _check_mdat_range(mdats: bytearray, start: int, end: int) -> None:
    # Runs can be out of physical order. Search packed (start, end) pairs
    # without allocating a Python object per box or rescanning the resource.
    lo, hi = 0, len(mdats) // 16
    while lo < hi:
        mid = (lo + hi) // 2
        pos = mid * 16
        first = int.from_bytes(mdats[pos:pos + 8], "big")
        limit = int.from_bytes(mdats[pos + 8:pos + 16], "big")
        if start < first:
            hi = mid
        elif start >= limit:
            lo = mid + 1
        elif end <= limit:
            return
        else:
            break
    raise HLSDownloadError("Truncated HLS fMP4 sample data outside mdat")


def _read_trex_sizes(data: bytes, start: int, end: int, sizes: dict[int, int]) -> None:
    """Track defaults from this movie only. An absent or zero size proves no extent."""
    for kind, _, first, limit in _fmp4_boxes(data, start, end):
        if kind == b"mvex":
            for child, _, pos, stop in _fmp4_boxes(data, first, limit):
                if child == b"trex" and stop - pos >= 24 and data[pos] == 0:
                    track = int.from_bytes(data[pos + 4:pos + 8], "big")
                    size = int.from_bytes(data[pos + 16:pos + 20], "big")
                    # Duplicate track defaults are ambiguous, never guess.
                    sizes[track] = size if track not in sizes else 0


def _check_traf(
    data: bytes, start: int, end: int, moof: int, implicit_base: int | None,
    mdats: bytearray, track_sizes: dict[int, int], origin: int | None,
) -> int | None:
    """Validate locatable runs and return the implicit base for the next track."""
    base = cursor = default_size = None
    for kind, _, pos, limit in _fmp4_boxes(data, start, end):
        if kind not in (b"tfhd", b"trun"):
            continue
        if limit - pos < 8:
            raise HLSDownloadError("Truncated HLS fMP4 track header")
        flags = int.from_bytes(data[pos:pos + 4], "big")  # includes FullBox version
        if kind == b"tfhd":
            if flags & ~0x03003B:
                return None
            track = int.from_bytes(data[pos + 4:pos + 8], "big")
            default_size = track_sizes.get(track) or None
            pos += 8
            if flags & 1:
                # Absolute offsets require a known file origin. A separate
                # init map and an independent segment need not share one.
                if pos + 8 > limit:
                    raise HLSDownloadError("Truncated HLS fMP4 base offset")
                base = None if origin is None else int.from_bytes(data[pos:pos + 8], "big") - origin
                pos += 8
            else:
                base = moof if flags & 0x020000 else implicit_base
            cursor = base
            # Skip optional description index and default duration.
            pos += 4 * bin(flags & 0x0A).count("1")
            if pos + 4 * bin(flags & 0x30).count("1") > limit:
                raise HLSDownloadError("Truncated HLS fMP4 track defaults")
            if flags & 0x10:
                default_size = int.from_bytes(data[pos:pos + 4], "big")
            continue

        if flags & ~0x01000F05:  # unknown trun version or field layout
            cursor = None
            continue
        count = int.from_bytes(data[pos + 4:pos + 8], "big")
        pos += 8
        # data_offset, first_sample_flags, then duration/size/flags/time offset per sample.
        table = pos + 4 * bin(flags & 5).count("1")
        stride = 4 * bin(flags & 0xF00).count("1")
        if table + count * stride > limit:
            raise HLSDownloadError("Truncated HLS fMP4 sample table")
        if flags & 1 and base is not None:
            cursor = base + int.from_bytes(data[pos:pos + 4], "big", signed=True)
        if not count or cursor is None:
            continue
        if flags & 0x200:
            first = table + (4 if flags & 0x100 else 0)
            length = sum(int.from_bytes(data[i:i + 4], "big")
                         for i in range(first, first + count * stride, stride))
        elif default_size is not None:
            length = count * default_size
        else:
            # Unknown size breaks the chain until a new explicit offset.
            cursor = None
            continue
        if length:
            _check_mdat_range(mdats, cursor, cursor + length)
        cursor += length
    return cursor


def _write_fmp4_part(
    handle: Any, data: bytes, *, segment: HLSSegment, initialized: bool, last: bool,
    track_sizes: dict[int, int] | None = None,
) -> None:
    """Check box and known sample boundaries before appending any bytes."""
    if track_sizes is None:
        track_sizes = {}
    mdats = bytearray()
    to_eof: int | None = None
    has_movie = initialized
    has_payload = False
    needs_data = False
    has_fragment = False
    for kind, pos, start, end in _fmp4_boxes(data, 0, len(data)):
        if data[pos:pos + 4] == bytes(4):
            to_eof = pos
        # An init map or byte-range slice may include a file-wide index that
        # legitimately references other ranges of that resource.
        if kind == b"sidx" and not segment.is_init and segment.byte_range is None:
            _check_sidx_extent(data, start, end)
        elif kind == b"moov" and end > start:
            has_movie = True
        elif kind == b"moof":
            # With no MAP, the first actual media segment must provide its
            # own initialization before any movie fragment, even after GAPs.
            if not has_movie:
                raise HLSDownloadError("Missing HLS fMP4 movie initialization")
            if needs_data or end == start:
                raise HLSDownloadError("Incomplete HLS fMP4 fragment")
            needs_data = True
        elif kind == b"mdat" and end > start:
            mdats.extend(start.to_bytes(8, "big"))
            mdats.extend(end.to_bytes(8, "big"))
            has_payload = True
            if needs_data:
                needs_data = False
                has_fragment = True
    if not has_movie:
        raise HLSDownloadError("Missing HLS fMP4 movie initialization")
    # A complete standalone (non-fragmented) MP4 may have mdat before moov.
    standalone = not initialized and last and has_payload
    if needs_data or (not segment.is_init and not (has_fragment or standalone)):
        raise HLSDownloadError("Missing HLS fMP4 media data")
    if has_fragment or not last:
        origin = segment.byte_range[0] if segment.byte_range else (None if initialized else 0)
        for kind, moof, start, end in _fmp4_boxes(data, 0, len(data)):
            if kind == b"moov":
                track_sizes.clear()
                if end - start >= 8:
                    _read_trex_sizes(data, start, end, track_sizes)
            if kind != b"moof" or segment.is_init or end - start < 8:
                continue
            implicit_base: int | None = moof
            for child, _, first, limit in _fmp4_boxes(data, start, end):
                if child == b"traf":
                    implicit_base = _check_traf(
                        data, first, limit, moof, implicit_base, mdats, track_sizes, origin,
                    )
    if to_eof is None or last:
        handle.write(data)
        return
    # A size of zero extends to the end of the *resource*. Keep it from
    # swallowing later fragments in the concatenated file. Preserve offsets
    # and avoid copying the payload, which can span the entire byte budget.
    view = memoryview(data)
    handle.write(view[:to_eof])
    handle.write((len(data) - to_eof).to_bytes(4, "big"))
    handle.write(view[to_eof + 4:])


def _strip_id3v2_prefix(head: bytes) -> bytes:
    """If head starts with an ID3v2 tag (common on RFC 8216 HLS ADTS AAC), return bytes after it."""
    if len(head) < 10 or not head.startswith(b"ID3"):
        return head
    size_bytes = head[6:10]
    if any(b & 0x80 for b in size_bytes):
        return head
    tag_size = (size_bytes[0] << 21) | (size_bytes[1] << 14) | (size_bytes[2] << 7) | size_bytes[3]
    offset = 10 + tag_size
    if offset < len(head):
        return head[offset:]
    return b""


def _detect_assembled_hls_ext(
    head: bytes, meta: dict[str, Any] | None, *, has_init_map: bool
) -> str:
    """Honest passive extension detection: never mislabel raw MPEG-TS as .mp4."""
    meta = meta or {}
    mime = str(meta.get("mime_type") or "").split(";")[0].strip().lower()
    hint_ext = str(meta.get("extension") or meta.get("container") or "").strip().lower().lstrip(".")
    is_audio_only = (
        mime.startswith("audio/")
        or hint_ext in ("m4a", "aac", "mp3", "opus", "ogg")
        or (meta.get("has_audio") is True and not meta.get("video_codec") and not meta.get("height"))
    )
    if len(head) >= 8 and head[4:8] in (b"ftyp", b"styp"):
        brand = head[8:12] if len(head) >= 12 else b""
        if brand in (b"M4A ", b"M4B ") or is_audio_only:
            return "m4a"
        return "mp4"
    if has_init_map:
        return "m4a" if is_audio_only else "mp4"
    if head.startswith(b"ID3"):
        after_id3 = _strip_id3v2_prefix(head)
        if len(after_id3) >= 2 and after_id3[0] == 0xFF and (after_id3[1] & 0xF6) == 0xF0:
            return "aac"
        if hint_ext == "aac" or mime in ("audio/aac", "audio/aacp"):
            return "aac"
        return "mp3"
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xF6) == 0xF0:
        return "aac"
    if len(head) >= 2 and head[0] == 0xFF and (head[1] & 0xE6) == 0xE2:
        return "mp3"
    if len(head) >= 189 and head[0] == 0x47 and head[188] == 0x47:
        return "ts"
    if len(head) >= 1 and head[0] == 0x47:
        return "ts"
    if hint_ext in ("m4a", "mp3", "aac", "mp4", "ts"):
        return hint_ext
    return "ts"


_HLS_TRANSIENT_STATUSES = frozenset({500, 502, 503, 504})
_HLS_TRANSIENT_ERRORS = (
    http.client.RemoteDisconnected,
    http.client.BadStatusLine,
    ConnectionResetError,
    BrokenPipeError,
    urllib.error.URLError,
)


def _fetch_hls_segment_bytes(
    fetcher: SafeHTTPFetcher, seg: HLSSegment, budget: _SharedByteBudget
) -> bytes:
    """Stream one HLS segment under the shared atomic byte budget with strict byterange checks."""
    hdrs: dict[str, str] = {}
    expected_len: int | None = None
    if seg.byte_range is not None:
        start, end = seg.byte_range
        expected_len = end - start + 1
        hdrs["Range"] = f"bytes={start}-{end}"

    for attempt in range(2):
        budget.check_canceled()
        try:
            resp, _final_url = fetcher.open_url(
                seg.url,
                headers=hdrs or None,
                allow_loopback=False,
                allow_redirects=True,
                media_mode=True,
            )
        except HTTPStatusError as exc:
            if exc.status in (403, 410):
                raise HLSDownloadExpiredError(f"HLS segment expired (HTTP {exc.status})") from exc
            if attempt == 0 and exc.status in _HLS_TRANSIENT_STATUSES and not budget.cancel_event.is_set():
                continue
            raise HLSDownloadError(f"HLS segment failed (HTTP {exc.status})") from exc
        except _HLS_TRANSIENT_ERRORS as exc:
            if attempt == 0 and not budget.cancel_event.is_set():
                continue
            raise HLSDownloadError(f"HLS segment network error: {redact_sensitive(str(exc))}") from exc
        break

    try:
        status = int(getattr(resp, "status", 200))
        r_hdrs = _lower_headers(getattr(resp, "headers", None))
        if seg.byte_range is not None:
            if status not in (200, 206):
                raise HLSDownloadError(f"Unexpected HTTP {status} for HLS byterange segment")
            if status == 206:
                cr = parse_content_range(r_hdrs.get("content-range", ""))
                if cr is None or cr[0] != seg.byte_range[0] or cr[1] != seg.byte_range[1]:
                    raise HLSDownloadError("Mismatched Content-Range on HLS byterange 206 response")
        elif status != 200:
            raise HLSDownloadError(f"Unexpected HTTP {status} for HLS segment")

        cl_raw = r_hdrs.get("content-length", "").strip()
        is_200_byterange = seg.byte_range is not None and status == 200
        if is_200_byterange:
            assert seg.byte_range is not None
            br_start, br_end = seg.byte_range
            raw_hard_cap: int | None = br_end + 1
            if raw_hard_cap > budget.remaining():
                budget.mark_exceeded()
                raise SizeLimitExceededError(f"HLS stream exceeded {budget.max_bytes} byte limit")
        else:
            br_start, br_end = 0, -1
            raw_hard_cap = None
            if cl_raw.isdigit() and int(cl_raw) > budget.remaining():
                budget.mark_exceeded()
                raise SizeLimitExceededError(f"HLS stream exceeded {budget.max_bytes} byte limit")

        chunks: list[bytes] = []
        raw_total = 0
        while True:
            budget.check_canceled()
            if raw_hard_cap is not None:
                remaining_for_slice = raw_hard_cap - raw_total
                if remaining_for_slice <= 0:
                    break
                read_size = min(STREAM_CHUNK_BYTES, remaining_for_slice)
            else:
                read_size = STREAM_CHUNK_BYTES
            chunk = resp.read(read_size)
            if not chunk:
                break
            if raw_hard_cap is not None:
                take = chunk[: raw_hard_cap - raw_total]
                chunk_start = raw_total
                chunk_end = chunk_start + len(take)
                # Account every wire byte read (including discarded prefix) against the shared
                # budget so Range-ignoring 200 servers cannot amplify network transfer past max_bytes.
                budget.reserve(len(take))
                raw_total = chunk_end
                # Discard prefix bytes < br_start on the fly so RAM holds at most [br_start, br_end].
                if chunk_end > br_start:
                    slice_from = max(0, br_start - chunk_start)
                    chunks.append(take[slice_from:])
                if raw_total >= raw_hard_cap:
                    break
            else:
                budget.reserve(len(chunk))
                raw_total += len(chunk)
                chunks.append(chunk)

        body = b"".join(chunks)
        if cl_raw.isdigit() and raw_hard_cap is None and len(body) != int(cl_raw):
            raise HLSDownloadError(f"Truncated HLS segment ({len(body)} vs Content-Length {cl_raw})")
        if not body:
            raise HLSDownloadError("Empty HLS initialization segment" if seg.is_init else "Empty HLS media segment")

        if seg.byte_range is not None:
            assert expected_len is not None
            if status == 200:
                if raw_total <= br_end or len(body) != expected_len:
                    raise HLSDownloadError(
                        f"HLS byterange 200 response too short ({raw_total} bytes <= end {br_end})"
                    )
                return body
            if len(body) != expected_len:
                raise HLSDownloadError(
                    f"HLS byterange 206 length mismatch ({len(body)} vs expected {expected_len})"
                )
        return body
    finally:
        resp.close()


def _resolve_vod_playlist(fetcher: SafeHTTPFetcher, manifest_url: str) -> ParsedMediaPlaylist:
    try:
        resp = fetcher.fetch_bytes(
            manifest_url,
            max_bytes=MAX_HLS_MANIFEST_BYTES,
            allow_loopback=False,
            allow_redirects=True,
            media_mode=True,
        )
    except HTTPStatusError as exc:
        if exc.status in (403, 410):
            raise HLSDownloadExpiredError(f"HLS manifest expired (HTTP {exc.status})") from exc
        raise HLSDownloadError(f"HLS manifest fetch failed (HTTP {exc.status})") from exc
    text = resp.body.decode("utf-8", errors="replace")
    sub_uri = parse_master_playlist_best_uri(text, resp.url)
    if sub_uri is not None:
        try:
            sub_resp = fetcher.fetch_bytes(
                sub_uri,
                max_bytes=MAX_HLS_MANIFEST_BYTES,
                allow_loopback=False,
                allow_redirects=True,
                media_mode=True,
            )
        except HTTPStatusError as exc:
            if exc.status in (403, 410):
                raise HLSDownloadExpiredError(f"HLS rendition manifest expired (HTTP {exc.status})") from exc
            raise HLSDownloadError(f"HLS rendition fetch failed (HTTP {exc.status})") from exc
        text = sub_resp.body.decode("utf-8", errors="replace")
        return parse_vod_media_playlist(text, sub_resp.url)
    return parse_vod_media_playlist(text, resp.url)


def _remux_local_file_with_ffmpeg(
    src_path: Path,
    tmp_out: Path,
    output_dir: Path,
    container: str,
    detected_ext: str,
    subprocess_runner: Callable[..., Any],
) -> None:
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise HLSDownloadError("ffmpeg binary was not found on PATH")
    fmt_map = {"mp4": "mp4", "m4a": "ipod", "mkv": "matroska", "mov": "mov", "mp3": "mp3", "aac": "adts", "webm": "webm"}
    mux_fmt = fmt_map.get(container, "mp4")
    s_safe = resolve_jailed_path(output_dir, src_path.name, allow_subdirs=False)
    o_safe = resolve_jailed_path(output_dir, tmp_out.name, allow_subdirs=False)
    for p in (s_safe, o_safe):
        if str(p).startswith("-") or p.name.startswith("-") or ":" in p.name:
            raise SecurityError("Unsafe path rejected before ffmpeg HLS remux")
    cmd = [
        ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
        "-protocol_whitelist", "file", "-i", str(s_safe),
        "-c", "copy",
    ]
    if detected_ext == "aac" and container in ("m4a", "mp4", "mov"):
        cmd.extend(["-bsf:a", "aac_adtstoasc"])
    cmd.extend(["-f", mux_fmt, str(o_safe)])
    proc = subprocess_runner(
        cmd, shell=False, check=False, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=300, env=sanitized_subprocess_env(),
    )
    if getattr(proc, "returncode", 1) != 0:
        raw_err = getattr(proc, "stderr", b"")
        err_text = raw_err.decode("utf-8", errors="replace") if isinstance(raw_err, bytes) else str(raw_err)
        raise HLSDownloadError(f"ffmpeg HLS remux failed (exit {proc.returncode}): {redact_sensitive(err_text.strip())}")


def download_hls_to_staged_part(
    fetcher: SafeHTTPFetcher,
    manifest_urls: Sequence[str],
    output_dir: Path,
    stem: str,
    meta: dict[str, Any] | None,
    *,
    hls_engine: str = "builtin",
    connections: int = 4,
    allow_ffmpeg: bool = False,
    target_container: str | None = None,
    max_bytes: int = MAX_MEDIA_BYTES,
    subprocess_runner: Callable[..., Any] = subprocess.run,
    byte_budget: Any | None = None,
) -> tuple[Path, int, str, bool]:
    """Download a VOD HLS variant to a jailed staged .part file.

    Returns (part_path, byte_count, detected_ext, expired_403_410).
    """
    if hls_engine not in VALID_HLS_ENGINES:
        raise HLSDownloadError(f"Unsupported HLS engine: {hls_engine!r}")
    if hls_engine == "ffmpeg" and not allow_ffmpeg:
        raise HLSDownloadError("hls-engine=ffmpeg requires explicit --allow-ffmpeg")

    safe_stem = sanitize_filename_stem(stem, 48)
    clamped_conns = max(1, min(MAX_HLS_CONCURRENCY, int(connections)))
    saw_expired = False
    last_err: Exception | None = None

    for manifest_url in manifest_urls:
        part_path = resolve_jailed_path(
            output_dir, f".{safe_stem}.{os.getpid()}.{secrets.token_hex(4)}.hls.part", allow_subdirs=False
        )
        remux_out: Path | None = None
        budget: _SharedByteBudget | None = None
        try:
            playlist = _resolve_vod_playlist(fetcher, manifest_url)
            if playlist.has_discontinuity:
                raise HLSDownloadError(
                    "HLS playlist contains #EXT-X-DISCONTINUITY timestamp resets, which cannot be safely byte-concatenated"
                )

            all_segs: list[HLSSegment] = []
            if playlist.init_segment is not None:
                all_segs.append(playlist.init_segment)
            all_segs.extend(playlist.segments)

            budget = _SharedByteBudget(max_bytes, parent_budget=byte_budget)
            flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
            total_written = 0
            head_sample = b""
            fmp4 = False
            track_sizes: dict[int, int] = {}  # never carry defaults across fallback routes
            fd = os.open(part_path, flags, 0o600)
            with os.fdopen(fd, "wb") as handle:
                window_size = max(1, clamped_conns * 2)
                pool = ThreadPoolExecutor(max_workers=clamped_conns)
                pending_window: deque[Any] = deque()
                next_idx = 0
                try:
                    while next_idx < len(all_segs) and len(pending_window) < window_size:
                        pending_window.append(
                            pool.submit(_fetch_hls_segment_bytes, fetcher, all_segs[next_idx], budget)
                        )
                        next_idx += 1
                    try:
                        while pending_window:
                            segment = all_segs[next_idx - len(pending_window)]
                            fut = pending_window.popleft()
                            seg_bytes = fut.result()
                            bmff = seg_bytes[4:8] in _FMP4_BOX_TYPES
                            if bmff and not fmp4 and total_written:
                                raise HLSDownloadError("Missing valid HLS fMP4 initialization map")
                            total_written += len(seg_bytes)
                            if total_written > max_bytes:
                                budget.cancel_event.set()
                                raise SizeLimitExceededError(f"HLS stream exceeded {max_bytes} byte limit")
                            if len(head_sample) < 4096:
                                head_sample += seg_bytes[: 4096 - len(head_sample)]
                            if fmp4 or bmff:
                                _write_fmp4_part(
                                    handle, seg_bytes, segment=segment,
                                    initialized=fmp4, last=segment is all_segs[-1], track_sizes=track_sizes,
                                )
                                fmp4 = True
                            else:
                                handle.write(seg_bytes)
                            if next_idx < len(all_segs) and not budget.cancel_event.is_set():
                                pending_window.append(
                                    pool.submit(_fetch_hls_segment_bytes, fetcher, all_segs[next_idx], budget)
                                )
                                next_idx += 1
                    except BaseException:
                        budget.cancel_event.set()
                        for pending in pending_window:
                            pending.cancel()
                        raise
                finally:
                    pool.shutdown(wait=True, cancel_futures=True)
                handle.flush()
                os.fsync(handle.fileno())

            if total_written <= 0:
                raise HLSDownloadError("Downloaded HLS stream is empty")

            detected_ext = _detect_assembled_hls_ext(
                head_sample, meta, has_init_map=fmp4 or playlist.init_segment is not None
            )
            if hls_engine == "ffmpeg":
                default_ext = "m4a" if detected_ext in ("m4a", "aac") else ("mp3" if detected_ext == "mp3" else "mp4")
                target_ext = (
                    target_container
                    if target_container in ("mp4", "m4a", "mkv", "mov", "mp3", "aac", "webm")
                    else default_ext
                )
                remux_out = resolve_jailed_path(
                    output_dir, f".{safe_stem}.{os.getpid()}.{secrets.token_hex(4)}.remux.{target_ext}", allow_subdirs=False
                )
                _remux_local_file_with_ffmpeg(
                    part_path, remux_out, output_dir, target_ext, detected_ext, subprocess_runner
                )
                if part_path.exists() and not part_path.is_symlink():
                    part_path.unlink()
                final_size = remux_out.stat().st_size
                if final_size <= 0:
                    raise HLSDownloadError("ffmpeg HLS remux produced an empty file")
                if final_size > max_bytes:
                    raise SizeLimitExceededError(f"ffmpeg HLS remux output exceeded {max_bytes} byte limit")
                return remux_out, final_size, target_ext, False

            return part_path, total_written, detected_ext, False
        except BaseException as exc:
            # Interrupts must clean up the same staging files and reservations
            # as ordinary failures, but must never start another route.
            if part_path.exists() and not part_path.is_symlink():
                part_path.unlink()
            if remux_out is not None and remux_out.exists() and not remux_out.is_symlink():
                remux_out.unlink()
            if budget is not None:
                budget.release_parent()
            if not isinstance(exc, Exception) or isinstance(
                exc, (SecurityError, SizeLimitExceededError, BudgetYieldError)
            ):
                raise
            if isinstance(exc, HLSDownloadExpiredError):
                saw_expired = True
            last_err = exc

    if saw_expired:
        return Path(), 0, "", True
    raise HLSDownloadError(
        f"All {len(manifest_urls)} HLS routes failed: {redact_sensitive(str(last_err))}"
    ) from last_err

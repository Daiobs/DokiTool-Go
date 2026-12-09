#!/usr/bin/env python3
"""Optional client-side multimodal raw-material bundle builder (SE-2 / Media Ingestion v2).

Zero third-party Python dependencies (Python 3.9+ standard library only).
Builds a reproducible, sanitized, SHA-256-indexed local bundle in ONE `/api/parse` call:
- `manifest.json` (zero raw signed CDN URLs, zero credentials, zero host absolute paths)
- Compact progressive video (<= 720p by default for analysis bandwidth/CPU efficiency, or explicit variant)
- Optional local `ffmpeg` full-timeline stratified scene-cut keyframes with `(timestamp_ms, sha256, bytes, subtitle_excerpt)`
- Optional `ffprobe` media/audio descriptors and optional 16kHz mono PCM WAV ASR-ready track
- Optional public subtitle files + `[MM:SS]` timestamp anchors aligned to keyframes

Honesty & security invariants:
- Keyframe extraction is NOT semantic video understanding (`semantic_video_understanding_executed: false`).
- ASR-ready audio preparation is NOT speech transcription (`asr_transcription_executed: false`).
- Zero server-side media proxying, zero online AI tokens, zero Cookie transmission.
- Strictly jailed to explicit `--allow-write --output-dir`; `--allow-ffmpeg` required for ffmpeg/ffprobe subprocesses.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import time
from typing import Any, Callable
import wave

if __package__:
    from .api_client import (
        DEFAULT_API_BASE,
        DokiToolAPIError,
        DokiToolAuthError,
        DokiToolClient,
        build_media_digest,
        classify_audio_track_role,
        is_audio_only_variant,
    )
    from .client_parse import CLIENT_PARSE_MODES, load_client_parse_mode
    from .downloader import DownloadError, MAX_MULTI_ITEM_DOWNLOAD, download_media
    from .file_lock import FileLockTimeoutError, acquire_path_lock
    from .hls_downloader import sanitized_subprocess_env
    from .security import (
        MAX_MEDIA_BYTES,
        SecurityError,
        redact_sensitive,
        resolve_jailed_path,
        sanitize_filename_stem,
        validate_api_base,
        validate_output_dir,
    )
    from .subtitles import (
        SubtitleCue,
        extract_subtitles_with_refresh,
        parse_cues,
    )
else:
    from api_client import (
        DEFAULT_API_BASE,
        DokiToolAPIError,
        DokiToolAuthError,
        DokiToolClient,
        build_media_digest,
        classify_audio_track_role,
        is_audio_only_variant,
    )
    from client_parse import CLIENT_PARSE_MODES, load_client_parse_mode
    from downloader import DownloadError, MAX_MULTI_ITEM_DOWNLOAD, download_media
    from file_lock import FileLockTimeoutError, acquire_path_lock
    from hls_downloader import sanitized_subprocess_env
    from security import (
        MAX_MEDIA_BYTES,
        SecurityError,
        redact_sensitive,
        resolve_jailed_path,
        sanitize_filename_stem,
        validate_api_base,
        validate_output_dir,
    )
    from subtitles import (
        SubtitleCue,
        extract_subtitles_with_refresh,
        parse_cues,
    )

BUNDLE_SCHEMA_VERSION = "1.0"
DEFAULT_MAX_KEYFRAMES = 12
HARD_MAX_KEYFRAMES = 24
DEFAULT_MAX_KEYFRAME_WIDTH = 960
HARD_MAX_KEYFRAME_WIDTH = 1280
DEFAULT_MAX_TOTAL_KEYFRAME_BYTES = 2 * 1024 * 1024
HARD_MAX_TOTAL_KEYFRAME_BYTES = 4 * 1024 * 1024
PCM_16K_MONO_BYTES_PER_SEC = 16_000 * 2
DEFAULT_MAX_ASR_WAV_BYTES = 64 * 1024 * 1024
HARD_MAX_ASR_WAV_BYTES = 256 * 1024 * 1024
DEFAULT_MAX_BUNDLE_BYTES = 512 * 1024 * 1024
HARD_MAX_BUNDLE_BYTES = MAX_MEDIA_BYTES
DEFAULT_SCENE_THRESHOLD = 0.28
DEFAULT_MIN_GAP_SEC = 1.5
DEFAULT_FFMPEG_TIMEOUT_S = 30.0
HARD_MAX_FFMPEG_TIMEOUT_S = 60.0
DEFAULT_SUBTITLE_ALIGN_WINDOW_MS = 2500
MAX_RAW_SCENE_TIMESTAMPS = 5000

_SHOWINFO_PTS_RE = re.compile(r"pts_time:([0-9]+(?:\.[0-9]+)?)")
_SENSITIVE_QUERY_URL_RE = re.compile(
    r"https?://[^\s\"']+\?[^\s\"']*(?:sign|signature|sig|token|auth_key|xsec_token|hdnts|expires)=",
    re.IGNORECASE,
)


def probe_local_media_tools(
    *,
    which_fn: Callable[[str], str | None] = shutil.which,
) -> dict[str, Any]:
    """Probe optional local ffmpeg/ffprobe availability without raising."""
    ffmpeg_bin = which_fn("ffmpeg")
    ffprobe_bin = which_fn("ffprobe")
    return {
        "ffmpeg_available": bool(ffmpeg_bin),
        "ffprobe_available": bool(ffprobe_bin),
        "ffmpeg_path": ffmpeg_bin,
        "ffprobe_path": ffprobe_bin,
    }


def _make_private_stage_dir(parent: Path, prefix: str) -> Path:
    """Atomically create a private 0700 staging directory under parent (zero symlink follow)."""
    resolved_parent = parent.resolve()
    for _ in range(32):
        candidate = resolved_parent / f"{prefix}{secrets.token_hex(8)}"
        try:
            os.mkdir(candidate, 0o700)
            return candidate
        except FileExistsError:
            continue
    raise SecurityError("Failed to allocate unique private staging directory")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _format_ts_label(ts_ms: int) -> str:
    safe_ms = max(0, int(ts_ms))
    mins, rem_ms = divmod(safe_ms, 60_000)
    secs, ms = divmod(rem_ms, 1000)
    return f"{mins:02d}:{secs:02d}.{ms:03d}"


def select_asr_audio_variant(item: dict[str, Any]) -> str | None:
    """Choose the smallest directly downloadable standalone audio variant for ASR-only bundles.

    Used when keyframes are disabled and `prepare_asr_audio=True` so ASR ingestion does not
    download a full video file when a direct audio-only stream (e.g. M4A/Opus) is already available.
    """
    if not isinstance(item, dict) or item.get("type") not in ("video", "audio"):
        return None
    candidates: list[tuple[int, int, int, int, str]] = []
    for var in item.get("variants") or []:
        if not isinstance(var, dict) or var.get("state") == "deferred":
            continue
        vid = var.get("id")
        if not isinstance(vid, str) or not vid.strip():
            continue
        if not is_audio_only_variant(var):
            continue
        dlv = var.get("delivery") or {}
        if dlv.get("kind") != "file":
            continue
        direct_srcs = [
            s for s in (dlv.get("sources") or [])
            if isinstance(s, dict)
            and s.get("access", "direct") != "relay"
            and s.get("availability") != "unavailable"
            and isinstance(s.get("url"), str)
            and s["url"].strip()
        ]
        if not direct_srcs:
            continue
        role = classify_audio_track_role(var)
        role_penalty = 0 if role == "main" else (1 if role == "neutral" else 2)
        size = direct_srcs[0].get("size_bytes")
        has_size = 0 if isinstance(size, int) and size > 0 else 1
        size_val = size if isinstance(size, int) and size > 0 else 10**12
        md = var.get("metadata") or {}
        br = md.get("audio_bitrate_bps") or md.get("bitrate_bps")
        br_val = br if isinstance(br, int) and br > 0 else 10**9
        candidates.append((role_penalty, has_size, size_val, br_val, vid))
    if not candidates:
        return None
    candidates.sort()
    return candidates[0][4]


def select_compact_analysis_variant(item: dict[str, Any]) -> str | None:
    """Choose a compact progressive video variant (preferring 480..720p with audio) for ingestion.

    Avoids downloading multi-hundred-MB 4K streams when the goal is <=960px keyframes and 16kHz ASR audio.
    """
    if not isinstance(item, dict) or item.get("type") != "video":
        return None
    candidates: list[tuple[int, int, int, str]] = []
    for var in item.get("variants") or []:
        if not isinstance(var, dict) or var.get("state") == "deferred":
            continue
        vid = var.get("id")
        if not isinstance(vid, str) or not vid.strip():
            continue
        dlv = var.get("delivery") or {}
        if dlv.get("kind") != "file":
            continue
        srcs = dlv.get("sources") or []
        if not srcs:
            continue
        md = var.get("metadata") or {}
        if md.get("has_audio") is False:
            continue
        w = md.get("width") if isinstance(md.get("width"), int) and md["width"] > 0 else 0
        h = md.get("height") if isinstance(md.get("height"), int) and md["height"] > 0 else 0
        short_side = min(w, h) if (w and h) else (h or w or 9999)
        size = srcs[0].get("size_bytes")
        size_rank = size if isinstance(size, int) and size > 0 else 10**12
        # Prefer compact 480..720p first, then 721..1080p, then <480p, then >1080p
        if 480 <= short_side <= 720:
            tier = 0
        elif 720 < short_side <= 1080:
            tier = 1
        elif short_side < 480:
            tier = 2
        else:
            tier = 3
        candidates.append((tier, size_rank, short_side, vid))
    if not candidates:
        return None
    candidates.sort()
    return candidates[0][3]


def stratify_scene_timestamps(
    raw_timestamps: list[float],
    *,
    duration_sec: float,
    max_frames: int,
    min_gap_sec: float,
) -> list[float]:
    """Deduplicate by min_gap_sec and stratify across [0, duration_sec] to prevent front-loaded blindness."""
    clean = sorted(
        ts for ts in raw_timestamps
        if isinstance(ts, (int, float)) and math.isfinite(ts) and ts >= 0.0
    )[:MAX_RAW_SCENE_TIMESTAMPS]
    dedup: list[float] = []
    for ts in clean:
        if not dedup or (ts - dedup[-1]) >= min_gap_sec:
            dedup.append(ts)
    if len(dedup) <= max_frames:
        return dedup

    safe_dur = max(duration_sec, dedup[-1] if dedup else 1.0, 1.0)
    chosen: list[float] = [dedup[0]]
    bucket_span = safe_dur / float(max_frames)
    for bucket in range(1, max_frames):
        lo = bucket * bucket_span
        hi = (bucket + 1) * bucket_span
        in_bucket = [t for t in dedup if lo <= t < hi and (t - chosen[-1]) >= min_gap_sec]
        if in_bucket:
            chosen.append(in_bucket[0])

    if len(chosen) < max_frames:
        remaining = [t for t in dedup if t not in chosen]
        if remaining:
            need = max_frames - len(chosen)
            step = max(1.0, len(remaining) / float(need))
            idx = 0.0
            while len(chosen) < max_frames and int(idx) < len(remaining):
                cand = remaining[int(idx)]
                if all(abs(cand - x) >= min_gap_sec for x in chosen):
                    chosen.append(cand)
                idx += step
            chosen.sort()
    return chosen[:max_frames]


def probe_media_descriptor(
    media_path: Path,
    *,
    allow_ffmpeg: bool,
    ffprobe_bin: str | None,
    timeout_s: float = 15.0,
    subprocess_runner: Callable[..., Any] = subprocess.run,
) -> dict[str, Any]:
    """Probe codec/duration/resolution/audio stream metadata with fail-safe degradation."""
    size = media_path.stat().st_size
    if not allow_ffmpeg:
        return {"status": "skipped_disabled", "bytes": size}
    if not ffprobe_bin:
        return {"status": "unavailable_missing_ffprobe", "bytes": size}
    try:
        proc = subprocess_runner(
            [
                ffprobe_bin,
                "-v", "error",
                "-show_entries",
                "format=duration,size,bit_rate:stream=codec_type,codec_name,width,height,sample_rate,channels",
                "-of", "json",
                str(media_path),
            ],
            capture_output=True,
            text=True,
            env=sanitized_subprocess_env(),
            timeout=timeout_s,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return {"status": "probe_failed", "bytes": size}
    if getattr(proc, "returncode", 1) != 0:
        return {"status": "probe_failed", "bytes": size}
    try:
        raw = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError:
        return {"status": "probe_failed", "bytes": size}

    fmt = raw.get("format") or {}
    streams = raw.get("streams") or []
    v_streams = [s for s in streams if s.get("codec_type") == "video"]
    a_streams = [s for s in streams if s.get("codec_type") == "audio"]
    duration_ms = None
    if fmt.get("duration") is not None:
        try:
            dur = float(fmt["duration"])
            if math.isfinite(dur) and dur >= 0:
                duration_ms = int(round(dur * 1000))
        except (TypeError, ValueError):
            duration_ms = None

    return {
        "status": "probed",
        "bytes": size,
        "duration_ms": duration_ms,
        "video": (
            {
                "codec": v_streams[0].get("codec_name"),
                "width": v_streams[0].get("width"),
                "height": v_streams[0].get("height"),
            }
            if v_streams
            else None
        ),
        "audio": (
            {
                "codec": a_streams[0].get("codec_name"),
                "sample_rate": int(a_streams[0]["sample_rate"]) if a_streams[0].get("sample_rate") else None,
                "channels": a_streams[0].get("channels"),
            }
            if a_streams
            else None
        ),
    }


def extract_stratified_scene_keyframes(
    video_path: Path,
    keyframes_dir: Path,
    *,
    allow_ffmpeg: bool,
    ffmpeg_bin: str | None,
    duration_sec: float | None = None,
    scene_threshold: float = DEFAULT_SCENE_THRESHOLD,
    max_frames: int = DEFAULT_MAX_KEYFRAMES,
    max_width: int = DEFAULT_MAX_KEYFRAME_WIDTH,
    min_gap_sec: float = DEFAULT_MIN_GAP_SEC,
    max_total_bytes: int = DEFAULT_MAX_TOTAL_KEYFRAME_BYTES,
    timeout_s: float = DEFAULT_FFMPEG_TIMEOUT_S,
    cues: list[SubtitleCue] | None = None,
    relative_prefix: str = "keyframes",
    subprocess_runner: Callable[..., Any] = subprocess.run,
) -> dict[str, Any]:
    """Two-pass bounded full-timeline scene-cut keyframe extraction with subtitle alignment."""
    t0 = time.monotonic()
    if not allow_ffmpeg:
        return {
            "status": "skipped_disabled",
            "reason": "--allow-ffmpeg not enabled",
            "frames": [],
        }
    if not ffmpeg_bin:
        return {
            "status": "skipped_missing_ffmpeg",
            "reason": "ffmpeg binary not found on PATH",
            "frames": [],
        }

    if not (0.05 <= scene_threshold <= 0.95):
        raise ValueError("scene_threshold must be within [0.05, 0.95]")
    if not (1 <= max_frames <= HARD_MAX_KEYFRAMES):
        raise ValueError(f"max_frames must be within [1, {HARD_MAX_KEYFRAMES}]")
    if not (160 <= max_width <= HARD_MAX_KEYFRAME_WIDTH):
        raise ValueError(f"max_width must be within [160, {HARD_MAX_KEYFRAME_WIDTH}]")
    if not (0.5 <= min_gap_sec <= 30.0):
        raise ValueError("min_gap_sec must be within [0.5, 30.0]")
    if not (16_384 <= max_total_bytes <= HARD_MAX_TOTAL_KEYFRAME_BYTES):
        raise ValueError(f"max_total_bytes must be within [16384, {HARD_MAX_TOTAL_KEYFRAME_BYTES}]")
    if not (1.0 <= timeout_s <= HARD_MAX_FFMPEG_TIMEOUT_S):
        raise ValueError(f"timeout_s must be within [1.0, {HARD_MAX_FFMPEG_TIMEOUT_S}]")

    if keyframes_dir.is_symlink():
        raise SecurityError("Refusing to write into symlinked keyframes directory")
    keyframes_dir.mkdir(parents=True, exist_ok=True)
    resolved_kf_dir = keyframes_dir.resolve()
    for stale in keyframes_dir.glob("kf_*.jpg"):
        if stale.is_symlink():
            raise SecurityError(f"Refusing to overwrite symlinked keyframe file: {stale.name}")
        if stale.is_file():
            stale.unlink(missing_ok=True)
    env = sanitized_subprocess_env()

    # Pass 1: Fast downscaled (320px) metadata-only scene detection across full timeline (zero disk writes)
    try:
        p1 = subprocess_runner(
            [
                ffmpeg_bin,
                "-hide_banner",
                "-nostdin",
                "-i", str(video_path),
                "-vf", f"scale=320:-2,select='eq(n\\,0)+gt(scene\\,{scene_threshold:.2f})',showinfo",
                "-an",
                "-f", "null",
                "-",
            ],
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout_s,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return {"status": "failed", "reason": redact_sensitive(str(exc)), "frames": []}
    if getattr(p1, "returncode", 1) != 0:
        return {"status": "failed", "reason": f"ffmpeg scene scan exited {p1.returncode}", "frames": []}

    all_pts = [float(m.group(1)) for m in _SHOWINFO_PTS_RE.finditer(p1.stderr or "")]
    fallback_used = False
    if not all_pts:
        fallback_used = True
        all_pts = [0.0]

    eff_duration = duration_sec if (duration_sec is not None and duration_sec > 0) else (max(all_pts) if all_pts else 1.0)
    chosen_pts = stratify_scene_timestamps(
        all_pts,
        duration_sec=eff_duration,
        max_frames=max_frames,
        min_gap_sec=min_gap_sec,
    )

    # Pass 2: Fast input-seek (-ss before -i) decode into a private 0700 staging
    # directory, then atomically os.replace() into keyframes_dir so ffmpeg -y
    # can never follow a pre-planted symlink at a predictable kf_*.jpg filename.
    # When multiple timestamps are selected, fuse them into a single multi-input/
    # multi-output ffmpeg invocation to eliminate K-1 process spawns, with per-frame
    # fallback if any timestamp was missed or the fused command failed.
    frames: list[dict[str, Any]] = []
    total_bytes = 0
    budget_truncated = False
    stage_dir = _make_private_stage_dir(resolved_kf_dir, ".kf_stage_")
    try:
        stage_paths = [stage_dir / f"frame_{idx + 1:03d}.jpg" for idx in range(len(chosen_pts))]
        if len(chosen_pts) > 1:
            fused_cmd: list[str] = [ffmpeg_bin, "-hide_banner", "-nostdin", "-y"]
            for ts in chosen_pts:
                fused_cmd.extend(["-ss", f"{ts:.3f}", "-i", str(video_path)])
            for idx, sp in enumerate(stage_paths):
                fused_cmd.extend(
                    [
                        "-map", f"{idx}:v:0",
                        "-frames:v", "1",
                        "-vf", f"scale='min({max_width},iw):-2'",
                        "-q:v", "5",
                        str(sp),
                    ]
                )
            try:
                p2_fused = subprocess_runner(
                    fused_cmd,
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=min(timeout_s, max(10.0, 2.0 * len(chosen_pts))),
                    check=False,
                )
                if getattr(p2_fused, "returncode", 1) != 0:
                    for sp in stage_paths:
                        if sp.exists() and not sp.is_symlink() and sp.stat().st_size <= 0:
                            sp.unlink(missing_ok=True)
            except (OSError, subprocess.SubprocessError):
                pass

        for idx, ts in enumerate(chosen_pts):
            stage_path = stage_paths[idx]
            if not (stage_path.is_file() and not stage_path.is_symlink() and stage_path.stat().st_size > 0):
                stage_path.unlink(missing_ok=True)
                try:
                    p2 = subprocess_runner(
                        [
                            ffmpeg_bin,
                            "-hide_banner",
                            "-nostdin",
                            "-y",
                            "-ss", f"{ts:.3f}",
                            "-i", str(video_path),
                            "-frames:v", "1",
                            "-vf", f"scale='min({max_width},iw):-2'",
                            "-q:v", "5",
                            str(stage_path),
                        ],
                        capture_output=True,
                        text=True,
                        env=env,
                        timeout=min(10.0, timeout_s),
                        check=False,
                    )
                except (OSError, subprocess.SubprocessError):
                    stage_path.unlink(missing_ok=True)
                    continue
                if getattr(p2, "returncode", 1) != 0 or not stage_path.is_file() or stage_path.is_symlink():
                    stage_path.unlink(missing_ok=True)
                    continue
            frame_idx = len(frames) + 1
            ts_ms = int(round(ts * 1000))
            dest_name = f"kf_{frame_idx:03d}_{ts_ms}ms.jpg"
            dest_path = keyframes_dir / dest_name
            if dest_path.is_symlink():
                raise SecurityError(f"Refusing to overwrite symlinked keyframe file: {dest_name}")
            if dest_path.parent.resolve() != resolved_kf_dir:
                raise SecurityError("Keyframe path escaped jailed keyframes directory")
            size = stage_path.stat().st_size
            if size <= 0 or (total_bytes + size) > max_total_bytes:
                stage_path.unlink(missing_ok=True)
                budget_truncated = True
                break
            frame_sha = _sha256_file(stage_path)
            if dest_path.is_symlink():
                raise SecurityError(f"Refusing to overwrite symlinked keyframe file: {dest_name}")
            os.replace(stage_path, dest_path)
            total_bytes += size
            aligned = []
            if cues:
                for cue in cues:
                    if cue.end_ms >= ts_ms - DEFAULT_SUBTITLE_ALIGN_WINDOW_MS and cue.start_ms <= ts_ms + DEFAULT_SUBTITLE_ALIGN_WINDOW_MS:
                        aligned.append(cue.text)
            frames.append(
                {
                    "index": frame_idx,
                    "timestamp_ms": ts_ms,
                    "timestamp_label": _format_ts_label(ts_ms),
                    "relative_path": f"{relative_prefix.strip('/')}/{dest_name}",
                    "bytes": size,
                    "sha256": frame_sha,
                    "trigger": (
                        "static_scene_fallback"
                        if fallback_used
                        else ("opening_frame" if frame_idx == 1 else "scene_cut")
                    ),
                    **({"subtitle_excerpt": " ".join(aligned)[:240]} if aligned else {}),
                }
            )
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)

    coverage_pct = (
        round(min(100.0, (frames[-1]["timestamp_ms"] / (eff_duration * 1000.0)) * 100.0), 1)
        if frames and eff_duration > 0
        else 0.0
    )
    return {
        "status": "extracted" if frames else "empty",
        "method": "ffmpeg_two_pass_stratified_scene",
        "scene_threshold": scene_threshold,
        "min_gap_sec": min_gap_sec,
        "raw_scene_candidates": len(all_pts),
        "kept_frames": len(frames),
        "timeline_coverage_pct": coverage_pct,
        "total_bytes": total_bytes,
        "budget_bytes": max_total_bytes,
        "budget_truncated": budget_truncated,
        "elapsed_ms": int((time.monotonic() - t0) * 1000),
        "frames": frames,
    }


def _compute_dir_bytes(root: Path) -> int:
    """Sum regular non-symlink file sizes recursively inside root."""
    total = 0
    for dirpath, _dirnames, filenames in os.walk(root, followlinks=False):
        base = Path(dirpath)
        for name in filenames:
            p = base / name
            if p.is_symlink():
                continue
            try:
                total += p.stat().st_size
            except OSError:
                continue
    return total


def _probe_wav_descriptor_stdlib(wav_path: Path) -> dict[str, Any] | None:
    """Zero-subprocess stdlib `wave` probe for valid PCM WAV headers; returns None on non-WAV/stub bytes."""
    if wav_path.is_symlink() or not wav_path.is_file():
        return None
    try:
        with wave.open(str(wav_path), "rb") as wf:
            nchannels = int(wf.getnchannels())
            sampwidth = int(wf.getsampwidth())
            framerate = int(wf.getframerate())
            nframes = int(wf.getnframes())
        if nchannels <= 0 or sampwidth <= 0 or framerate <= 0 or nframes < 0:
            return None
        size_bytes = wav_path.stat().st_size
        duration_ms = int(round((nframes / float(framerate)) * 1000.0))
        bit_rate = framerate * nchannels * sampwidth * 8
        codec = f"pcm_s{sampwidth * 8}le" if sampwidth > 1 else "pcm_u8"
        out: dict[str, Any] = {
            "status": "probed",
            "format_name": "wav",
            "size_bytes": size_bytes,
            "bit_rate": bit_rate,
            "audio": {
                "codec": codec,
                "sample_rate": framerate,
                "channels": nchannels,
            },
        }
        if duration_ms > 0:
            out["duration_ms"] = duration_ms
        return out
    except (wave.Error, EOFError, OSError, ValueError):
        return None


def export_asr_ready_audio(
    source_media: Path,
    dest_wav: Path,
    *,
    allow_ffmpeg: bool,
    ffmpeg_bin: str | None,
    ffprobe_bin: str | None,
    duration_sec: float | None = None,
    max_wav_bytes: int = DEFAULT_MAX_ASR_WAV_BYTES,
    timeout_s: float = DEFAULT_FFMPEG_TIMEOUT_S,
    subprocess_runner: Callable[..., Any] = subprocess.run,
) -> dict[str, Any]:
    """Export 16kHz mono PCM WAV ready for local downstream ASR (e.g. faster-whisper)."""
    if not allow_ffmpeg:
        return {"status": "skipped_disabled", "asr_executed": False}
    if not ffmpeg_bin:
        return {"status": "skipped_missing_ffmpeg", "asr_executed": False}
    if dest_wav.is_symlink():
        raise SecurityError(f"Refusing to overwrite symlinked ASR audio file: {dest_wav.name}")
    dest_parent = dest_wav.parent
    if dest_parent.is_symlink():
        raise SecurityError("Refusing to write ASR audio into symlinked directory")

    effective_max_wav = max(0, min(int(max_wav_bytes), HARD_MAX_ASR_WAV_BYTES))
    if effective_max_wav <= 44:
        return {
            "status": "skipped_exceeds_max_bytes",
            "asr_executed": False,
            "max_bytes": effective_max_wav,
            "reason": f"remaining ASR WAV budget ({effective_max_wav} bytes) is too small",
        }
    if duration_sec is not None and math.isfinite(duration_sec) and duration_sec > 0:
        est_wav_bytes = 44 + int(math.ceil(duration_sec * PCM_16K_MONO_BYTES_PER_SEC))
        if est_wav_bytes > effective_max_wav:
            return {
                "status": "skipped_exceeds_max_bytes",
                "asr_executed": False,
                "estimated_bytes": est_wav_bytes,
                "max_bytes": effective_max_wav,
                "reason": (
                    f"estimated 16kHz mono PCM WAV ({est_wav_bytes} bytes) exceeds "
                    f"max_asr_wav_bytes ({effective_max_wav} bytes)"
                ),
            }

    dest_parent.mkdir(parents=True, exist_ok=True)
    t0 = time.monotonic()
    stage_dir = _make_private_stage_dir(dest_parent, ".asr_stage_")
    stage_wav = stage_dir / "audio_asr_16k.wav"
    max_probe_sec = max(1.0, (effective_max_wav / float(PCM_16K_MONO_BYTES_PER_SEC)) + 1.0)
    try:
        try:
            proc = subprocess_runner(
                [
                    ffmpeg_bin,
                    "-hide_banner",
                    "-nostdin",
                    "-y",
                    "-i", str(source_media),
                    "-vn",
                    "-t", f"{max_probe_sec:.3f}",
                    "-ac", "1",
                    "-ar", "16000",
                    "-c:a", "pcm_s16le",
                    str(stage_wav),
                ],
                capture_output=True,
                text=True,
                env=sanitized_subprocess_env(),
                timeout=timeout_s,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return {"status": "failed", "asr_executed": False}
        if getattr(proc, "returncode", 1) != 0 or not stage_wav.is_file() or stage_wav.is_symlink() or stage_wav.stat().st_size <= 44:
            return {"status": "skipped_no_audio", "asr_executed": False}
        wav_bytes = stage_wav.stat().st_size
        if wav_bytes > effective_max_wav:
            return {
                "status": "skipped_exceeds_max_bytes",
                "asr_executed": False,
                "actual_bytes": wav_bytes,
                "max_bytes": effective_max_wav,
                "reason": (
                    f"exported 16kHz mono PCM WAV ({wav_bytes} bytes) exceeds "
                    f"max_asr_wav_bytes ({effective_max_wav} bytes)"
                ),
            }
        if dest_wav.is_symlink():
            raise SecurityError(f"Refusing to overwrite symlinked ASR audio file: {dest_wav.name}")
        wav_sha = _sha256_file(stage_wav)
        os.replace(stage_wav, dest_wav)
    finally:
        shutil.rmtree(stage_dir, ignore_errors=True)
    desc = _probe_wav_descriptor_stdlib(dest_wav)
    if desc is None:
        desc = probe_media_descriptor(
            dest_wav,
            allow_ffmpeg=True,
            ffprobe_bin=ffprobe_bin,
            subprocess_runner=subprocess_runner,
        )
    return {
        "status": "ready_for_downstream_asr_not_executed",
        "asr_executed": False,
        "relative_path": dest_wav.name,
        "bytes": wav_bytes,
        "max_bytes": effective_max_wav,
        "sha256": wav_sha,
        "descriptor": desc,
        "elapsed_ms": int((time.monotonic() - t0) * 1000),
    }


def _assert_manifest_sanitized(manifest: dict[str, Any]) -> None:
    dumped = json.dumps(manifest, ensure_ascii=False)
    if _SENSITIVE_QUERY_URL_RE.search(dumped):
        raise SecurityError("Refusing to write manifest containing signed CDN URL query parameters")


def build_multimodal_bundle(
    client: DokiToolClient,
    share_url: str,
    output_dir: Path,
    *,
    allow_write: bool,
    allow_ffmpeg: bool = False,
    overwrite: bool = False,
    platform: str | None = None,
    item_id: str | None = None,
    all_items: bool = False,
    variant_id: str | None = None,
    prefer_compact_video: bool = True,
    extract_keyframes: bool = True,
    prepare_asr_audio: bool = False,
    include_subtitles: bool = True,
    subtitle_lang: str | None = None,
    subtitle_kind: str = "all",
    max_keyframes: int = DEFAULT_MAX_KEYFRAMES,
    scene_threshold: float = DEFAULT_SCENE_THRESHOLD,
    min_gap_sec: float = DEFAULT_MIN_GAP_SEC,
    max_total_keyframe_bytes: int = DEFAULT_MAX_TOTAL_KEYFRAME_BYTES,
    max_asr_wav_bytes: int = DEFAULT_MAX_ASR_WAV_BYTES,
    max_bundle_bytes: int = DEFAULT_MAX_BUNDLE_BYTES,
    which_fn: Callable[[str], str | None] = shutil.which,
    subprocess_runner: Callable[..., Any] = subprocess.run,
) -> dict[str, Any]:
    """Parse once, download media into a jailed bundle folder, and write sanitized manifest.json."""
    if not allow_write:
        raise SecurityError("Local bundle write is disabled; explicit --allow-write --output-dir is required")
    if all_items and (item_id is not None or variant_id is not None):
        raise DownloadError(
            "all_items cannot be combined with item_id or variant_id",
            code="INVALID_INPUT",
            category="invalid_input",
            retryable=False,
        )
    if not isinstance(max_bundle_bytes, int) or max_bundle_bytes <= 0 or max_bundle_bytes > HARD_MAX_BUNDLE_BYTES:
        raise ValueError(f"max_bundle_bytes must be between 1 and {HARD_MAX_BUNDLE_BYTES}")
    if not isinstance(max_asr_wav_bytes, int) or max_asr_wav_bytes <= 0 or max_asr_wav_bytes > HARD_MAX_ASR_WAV_BYTES:
        raise ValueError(f"max_asr_wav_bytes must be between 1 and {HARD_MAX_ASR_WAV_BYTES}")

    t0 = time.monotonic()
    root = validate_output_dir(output_dir, create=True)
    tools = probe_local_media_tools(which_fn=which_fn)

    # Single-parse wrapper so digest, download, and subtitle discovery share 1 /api/parse call
    parse_calls = 0
    resolve_calls = 0
    refresh_calls = 0
    env = client.parse(share_url, platform=platform)
    parse_calls += 1
    tok = getattr(client, "_token", None)
    extra_secrets: tuple[str, ...] = (tok,) if isinstance(tok, str) and tok else ()
    digest = build_media_digest(env, extra_secrets=extra_secrets)
    data = env["data"]
    items = [it for it in (data.get("items") or []) if isinstance(it, dict)]
    if all_items:
        if not items:
            raise DownloadError("Parsed response contains no target items")
        if len(items) > MAX_MULTI_ITEM_DOWNLOAD:
            raise DownloadError(
                f"Post contains {len(items)} items, exceeding all_items limit ({MAX_MULTI_ITEM_DOWNLOAD})",
                code="MULTI_ITEM_LIMIT_EXCEEDED",
                category="invalid_input",
                retryable=False,
                next_step=f"Pass explicit --item-id per bundle instead of --all-items when >{MAX_MULTI_ITEM_DOWNLOAD} items.",
            )
        target_item = items[0]
    else:
        target_item = next((it for it in items if it.get("id") == item_id), None) if item_id else (items[0] if items else None)
        if not isinstance(target_item, dict):
            raise DownloadError("Parsed response contains no target item")

    base_id = data.get("content_id") or target_item.get("id") or "bundle"
    target_id_str = str(target_item.get("id") or "").strip()
    if not all_items and item_id and target_id_str and target_id_str != str(base_id):
        stem = sanitize_filename_stem(f"{data.get('platform', 'media')}_{base_id}_{target_id_str}")
    else:
        stem = sanitize_filename_stem(f"{data.get('platform', 'media')}_{base_id}")
    resolved_root = root.resolve()
    raw_bundle_dir = resolved_root / f"{stem}_bundle"
    if raw_bundle_dir.is_symlink():
        raise SecurityError("Refusing to write into symlinked bundle directory")
    bundle_dir = raw_bundle_dir.resolve()
    if bundle_dir.parent != resolved_root or bundle_dir != raw_bundle_dir:
        raise SecurityError("Bundle directory escaped jailed output_dir")
    if raw_bundle_dir.exists():
        if not overwrite:
            raise DownloadError(f"Bundle directory already exists (pass --overwrite to replace): {raw_bundle_dir.name}")

    # Resolve deferred items once before variant selection and download so compact selection
    # and resolved per-item subtitles work without duplicate /api/resolve round trips.
    active_env = env
    active_data = data
    if not all_items and target_item.get("state") == "deferred":
        resolve_url = target_item.get("resolve_url")
        if not isinstance(resolve_url, str) or not resolve_url.strip():
            raise DownloadError("Deferred item cannot be downloaded without resolve_url")
        active_env = client.resolve(resolve_url)
        resolve_calls += 1
        active_data = active_env["data"]
        resolved_items = active_data.get("items") or []
        resolved_target = next(
            (it for it in resolved_items if isinstance(it, dict) and it.get("id") == target_item.get("id")),
            resolved_items[0] if resolved_items and isinstance(resolved_items[0], dict) else None,
        )
        if not isinstance(resolved_target, dict):
            raise DownloadError("Resolved response contains no target item")
        target_item = resolved_target

    chosen_variant = variant_id
    asr_audio_only_selected = False
    if not all_items and chosen_variant is None and prefer_compact_video and target_item.get("type") == "video":
        if prepare_asr_audio and not extract_keyframes:
            asr_var = select_asr_audio_variant(target_item)
            if asr_var is not None:
                chosen_variant = asr_var
                asr_audio_only_selected = True
        if chosen_variant is None:
            chosen_variant = select_compact_analysis_variant(target_item)

    # Reuse the single parsed/resolved envelope inside download_media via lightweight client proxy
    class _SingleParseClientProxy:
        def __init__(self, wrapped: DokiToolClient, cached: dict[str, Any]) -> None:
            self._wrapped = wrapped
            self._cached = cached
            self._used = False
            self.latest_env = cached

        def parse(self, url: str, *, platform: str | None = None, debug: bool = False) -> dict[str, Any]:
            nonlocal parse_calls
            if not self._used:
                self._used = True
                return self._cached
            res_env = self._wrapped.parse(url, platform=platform, debug=debug)
            parse_calls += 1
            self.latest_env = res_env
            return res_env

        def resolve(self, resolve_url: str) -> dict[str, Any]:
            nonlocal resolve_calls
            res_env = self._wrapped.resolve(resolve_url)
            resolve_calls += 1
            self.latest_env = res_env
            return res_env

        def refresh(self, *args: Any, **kwargs: Any) -> dict[str, Any]:
            nonlocal refresh_calls
            res_env = self._wrapped.refresh(*args, **kwargs)
            refresh_calls += 1
            self.latest_env = res_env
            return res_env

        def __getattr__(self, name: str) -> Any:
            return getattr(self._wrapped, name)

    # Build the entire bundle inside a private 0700 sibling staging directory on the
    # same filesystem, then atomically swap it into bundle_dir. This guarantees:
    # - --overwrite leaves zero stale subtitles / WAVs / old-extension media files
    # - failures leave zero half-baked files and never clobber an existing valid bundle
    stage_dir = _make_private_stage_dir(resolved_root, f".{stem}_stage_")
    committed = False
    try:
        dl_proxy = _SingleParseClientProxy(client, active_env)
        dl_result = download_media(
            dl_proxy,  # type: ignore[arg-type]
            share_url,
            output_dir=stage_dir,
            allow_write=True,
            allow_ffmpeg=allow_ffmpeg,
            overwrite=True,
            platform=platform,
            item_id=None if all_items else item_id,
            all_items=all_items,
            variant_id=None if all_items else chosen_variant,
            include_subtitles=False,
            max_media_bytes=max_bundle_bytes,
            subprocess_runner=subprocess_runner,
        )

        # Optional subtitle extraction & cue parsing for timestamp alignment
        latest_data = (
            dl_proxy.latest_env["data"]
            if isinstance(dl_proxy.latest_env, dict) and isinstance(dl_proxy.latest_env.get("data"), dict)
            else active_data
        )
        has_latest_subs = any(
            isinstance(att, dict) and att.get("role") == "subtitle"
            for att in (latest_data.get("attachments") or [])
        )
        subtitle_source_data = latest_data if has_latest_subs else data

        subtitle_records: list[dict[str, Any]] = []
        parsed_cues: list[SubtitleCue] = []
        if include_subtitles:
            sub_dir = stage_dir / "subtitles"
            sub_res = extract_subtitles_with_refresh(
                dl_proxy,
                share_url,
                subtitle_source_data,
                fetcher=client.fetcher,
                lang=subtitle_lang,
                track_kind=subtitle_kind,
                output_format="vtt",
                select_all=False,
                redact_track_urls=True,
            )
            extracted_subs = sub_res.get("tracks") if isinstance(sub_res, dict) else []
            if extracted_subs:
                if sub_dir.is_symlink():
                    raise SecurityError("Refusing to write into symlinked subtitles directory")
                sub_dir.mkdir(parents=True, exist_ok=True)
                for idx, sub in enumerate(extracted_subs, 1):
                    if not isinstance(sub, dict):
                        continue
                    content = str(sub.get("content") or "")
                    lang_stem = sanitize_filename_stem(str(sub.get("language") or "und"), max_chars=24)
                    sub_name = f"sub_{idx:02d}_{lang_stem}.vtt"
                    sub_path = resolve_jailed_path(sub_dir, sub_name, allow_subdirs=False)
                    if sub_path.is_symlink():
                        raise SecurityError("Refusing to write into symlinked subtitle file")
                    sub_path.write_text(content, encoding="utf-8")
                    if not parsed_cues and content:
                        parsed_cues = parse_cues(content, "vtt")
                    subtitle_records.append(
                        {
                            "id": sub.get("id"),
                            "language": sub.get("language"),
                            "track_kind": sub.get("track_kind"),
                            "cue_count": sub.get("cue_count"),
                            "relative_path": f"subtitles/{sub_name}",
                            "bytes": sub_path.stat().st_size,
                            "sha256": _sha256_file(sub_path),
                        }
                    )

        bundle_warnings: list[str] = list(dl_result.get("warnings") or [])

        def _process_downloaded_item(
            item_meta: dict[str, Any],
            item_files: list[dict[str, Any]],
            *,
            selected_variant_id: Any,
            compact_selected: bool,
            asr_audio_only: bool = False,
            item_index: int | None,
        ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
            primary_entry = next(
                (f for f in item_files if isinstance(f, dict) and f.get("role") in ("muxed", "main", "media", "hls", "video")),
                item_files[0],
            )
            saved_media = resolve_jailed_path(stage_dir, str(primary_entry["file"]), allow_subdirs=False)
            media_rel = saved_media.relative_to(stage_dir).as_posix()

            companion_files: list[dict[str, Any]] = []
            saved_audio: Path | None = None
            saved_motion: Path | None = None
            motion_descriptor: dict[str, Any] = {}
            for entry in item_files:
                if entry is primary_entry or not isinstance(entry, dict) or not entry.get("file"):
                    continue
                comp_path = resolve_jailed_path(stage_dir, str(entry["file"]), allow_subdirs=False)
                comp_role = str(entry.get("role") or "companion")
                comp_rec: dict[str, Any] = {
                    "role": comp_role,
                    "relative_path": comp_path.relative_to(stage_dir).as_posix(),
                    "bytes": comp_path.stat().st_size,
                    "sha256": _sha256_file(comp_path),
                }
                if comp_role in ("motion", "video", "audio"):
                    comp_desc = probe_media_descriptor(
                        comp_path,
                        allow_ffmpeg=allow_ffmpeg,
                        ffprobe_bin=tools["ffprobe_path"],
                        subprocess_runner=subprocess_runner,
                    )
                    comp_rec["descriptor"] = comp_desc
                    if comp_role == "motion" and saved_motion is None:
                        saved_motion = comp_path
                        motion_descriptor = comp_desc
                if comp_role == "audio" and saved_audio is None:
                    saved_audio = comp_path
                companion_files.append(comp_rec)

            media_descriptor = probe_media_descriptor(
                saved_media,
                allow_ffmpeg=allow_ffmpeg,
                ffprobe_bin=tools["ffprobe_path"],
                subprocess_runner=subprocess_runner,
            )

            is_video = item_meta.get("type") == "video"
            is_live_photo_motion = item_meta.get("type") == "live_photo" and saved_motion is not None
            keyframe_source = saved_media if is_video else (saved_motion if is_live_photo_motion else None)
            keyframe_desc = media_descriptor if is_video else (motion_descriptor if is_live_photo_motion else {})
            dur_ms = keyframe_desc.get("duration_ms") or item_meta.get("duration_ms")
            dur_sec = (float(dur_ms) / 1000.0) if dur_ms else None

            can_run_kf = keyframe_source is not None and extract_keyframes
            can_run_asr = prepare_asr_audio and (is_video or is_live_photo_motion or item_meta.get("type") == "audio")
            rem_total_before_deriv = max(0, max_bundle_bytes - _compute_dir_bytes(stage_dir))
            eff_kf_budget = min(max_total_keyframe_bytes, rem_total_before_deriv) if can_run_kf else 0
            eff_wav_cap_parallel = min(max_asr_wav_bytes, rem_total_before_deriv) if can_run_asr else 0
            overlap_kf_and_asr = (
                allow_ffmpeg
                and can_run_kf
                and can_run_asr
                and eff_kf_budget > 0
                and eff_wav_cap_parallel > 44
                and rem_total_before_deriv >= (eff_kf_budget + eff_wav_cap_parallel)
            )

            if overlap_kf_and_asr:
                assert keyframe_source is not None
                kf_dir = (
                    stage_dir / "keyframes" / f"item_{item_index:02d}"
                    if item_index is not None
                    else stage_dir / "keyframes"
                )
                kf_rel_prefix = f"keyframes/item_{item_index:02d}" if item_index is not None else "keyframes"
                wav_name = f"audio_asr_16k_item_{item_index:02d}.wav" if item_index is not None else "audio_asr_16k.wav"
                asr_dest = resolve_jailed_path(stage_dir, wav_name, allow_subdirs=False)
                asr_source = saved_audio or (saved_motion if is_live_photo_motion else saved_media)
                with ThreadPoolExecutor(max_workers=2) as deriv_pool:
                    kf_fut = deriv_pool.submit(
                        extract_stratified_scene_keyframes,
                        keyframe_source,
                        kf_dir,
                        allow_ffmpeg=allow_ffmpeg,
                        ffmpeg_bin=tools["ffmpeg_path"],
                        duration_sec=dur_sec,
                        scene_threshold=scene_threshold,
                        max_frames=max_keyframes,
                        min_gap_sec=min_gap_sec,
                        max_total_bytes=eff_kf_budget,
                        cues=parsed_cues or None,
                        relative_prefix=kf_rel_prefix,
                        subprocess_runner=subprocess_runner,
                    )
                    asr_fut = deriv_pool.submit(
                        export_asr_ready_audio,
                        asr_source,
                        asr_dest,
                        allow_ffmpeg=allow_ffmpeg,
                        ffmpeg_bin=tools["ffmpeg_path"],
                        ffprobe_bin=tools["ffprobe_path"],
                        duration_sec=dur_sec,
                        max_wav_bytes=eff_wav_cap_parallel,
                        subprocess_runner=subprocess_runner,
                    )
                    kf_info = kf_fut.result()
                    asr_info = asr_fut.result()
                if asr_info.get("status") == "skipped_exceeds_max_bytes" and asr_info.get("reason"):
                    warn_msg = f"ASR WAV skipped: {asr_info['reason']}"
                    if warn_msg not in bundle_warnings:
                        bundle_warnings.append(warn_msg)
            else:
                if keyframe_source is None:
                    kf_info = {
                        "status": "skipped_non_video",
                        "reason": f"item type is '{item_meta.get('type')}'",
                        "frames": [],
                    }
                elif not extract_keyframes:
                    kf_info = {"status": "skipped_disabled", "reason": "keyframes disabled by flag", "frames": []}
                else:
                    rem_for_kf = max(0, max_bundle_bytes - _compute_dir_bytes(stage_dir))
                    eff_kf_budget = min(max_total_keyframe_bytes, rem_for_kf)
                    if eff_kf_budget <= 0:
                        kf_info = {
                            "status": "skipped_exceeds_max_bytes",
                            "reason": f"remaining bundle budget ({rem_for_kf} bytes) exhausted before keyframes",
                            "frames": [],
                        }
                    else:
                        kf_dir = (
                            stage_dir / "keyframes" / f"item_{item_index:02d}"
                            if item_index is not None
                            else stage_dir / "keyframes"
                        )
                        kf_rel_prefix = f"keyframes/item_{item_index:02d}" if item_index is not None else "keyframes"
                        kf_info = extract_stratified_scene_keyframes(
                            keyframe_source,
                            kf_dir,
                            allow_ffmpeg=allow_ffmpeg,
                            ffmpeg_bin=tools["ffmpeg_path"],
                            duration_sec=dur_sec,
                            scene_threshold=scene_threshold,
                            max_frames=max_keyframes,
                            min_gap_sec=min_gap_sec,
                            max_total_bytes=eff_kf_budget,
                            cues=parsed_cues or None,
                            relative_prefix=kf_rel_prefix,
                            subprocess_runner=subprocess_runner,
                        )

                if not prepare_asr_audio:
                    asr_info = {"status": "skipped_disabled", "asr_executed": False}
                elif not is_video and not is_live_photo_motion and item_meta.get("type") != "audio":
                    asr_info = {"status": "skipped_no_audio", "asr_executed": False}
                else:
                    wav_name = f"audio_asr_16k_item_{item_index:02d}.wav" if item_index is not None else "audio_asr_16k.wav"
                    asr_dest = resolve_jailed_path(stage_dir, wav_name, allow_subdirs=False)
                    asr_source = saved_audio or (saved_motion if is_live_photo_motion else saved_media)
                    rem_for_wav = max(0, max_bundle_bytes - _compute_dir_bytes(stage_dir))
                    eff_wav_cap = min(max_asr_wav_bytes, rem_for_wav)
                    asr_info = export_asr_ready_audio(
                        asr_source,
                        asr_dest,
                        allow_ffmpeg=allow_ffmpeg,
                        ffmpeg_bin=tools["ffmpeg_path"],
                        ffprobe_bin=tools["ffprobe_path"],
                        duration_sec=dur_sec,
                        max_wav_bytes=eff_wav_cap,
                        subprocess_runner=subprocess_runner,
                    )
                    if asr_info.get("status") == "skipped_exceeds_max_bytes" and asr_info.get("reason"):
                        warn_msg = f"ASR WAV skipped: {asr_info['reason']}"
                        if warn_msg not in bundle_warnings:
                            bundle_warnings.append(warn_msg)

            media_obj: dict[str, Any] = {
                "item_id": item_meta.get("id"),
                "item_type": item_meta.get("type"),
                "selected_variant_id": selected_variant_id,
                "compact_analysis_selection": bool(compact_selected),
                **({"asr_audio_only_selection": True} if asr_audio_only else {}),
                "relative_path": media_rel,
                "bytes": saved_media.stat().st_size,
                "sha256": _sha256_file(saved_media),
                "descriptor": media_descriptor,
                **(
                    {"companion_audio_relative_path": saved_audio.relative_to(stage_dir).as_posix()}
                    if saved_audio is not None
                    else {}
                ),
                **(
                    {"companion_files": companion_files}
                    if companion_files
                    else {}
                ),
            }
            return media_obj, kf_info, asr_info

        bundle_items_manifest: list[dict[str, Any]] | None = None
        ok_item_count = 0
        failed_item_count = 0
        bundle_status = "ok"
        if all_items:
            raw_item_rows = dl_result.get("item_results") if isinstance(dl_result.get("item_results"), list) else []
            if not raw_item_rows:
                raise DownloadError("download_media returned no multi-item results")
            for row in raw_item_rows:
                if isinstance(row, dict) and row.get("status") == "error":
                    err_obj = row.get("error") if isinstance(row.get("error"), dict) else {}
                    if err_obj.get("code") == "MEDIA_SIZE_LIMIT_EXCEEDED":
                        raise DownloadError(
                            f"Bundle media download exceeded max_bundle_bytes ({max_bundle_bytes} bytes)",
                            code="BUNDLE_SIZE_LIMIT_EXCEEDED",
                            category="resource_limit",
                            retryable=False,
                        )
            items_by_id = {str(it.get("id") or ""): it for it in items}
            bundle_items_manifest = []
            primary_media_obj: dict[str, Any] | None = None
            primary_kf_info: dict[str, Any] = {"status": "skipped_non_video", "frames": []}
            primary_asr_info: dict[str, Any] = {"status": "skipped_disabled", "asr_executed": False}
            for row in raw_item_rows:
                if not isinstance(row, dict):
                    continue
                row_idx = int(row.get("index") or (len(bundle_items_manifest) + 1))
                row_id = str(row.get("item_id") or f"item-{row_idx}")
                if row.get("status") != "ok":
                    failed_item_count += 1
                    bundle_items_manifest.append(
                        {
                            "index": row_idx,
                            "item_id": row_id,
                            "status": "error",
                            "error": row.get("error") or {"message": "download failed"},
                        }
                    )
                    continue
                row_files = row.get("files") if isinstance(row.get("files"), list) else []
                if not row_files:
                    failed_item_count += 1
                    bundle_items_manifest.append(
                        {
                            "index": row_idx,
                            "item_id": row_id,
                            "status": "error",
                            "error": {"code": "EMPTY_ITEM_FILES", "message": "download returned no files"},
                        }
                    )
                    continue
                item_meta = items_by_id.get(row_id) or {"id": row_id, "type": "unknown"}
                m_obj, kf_info, asr_info = _process_downloaded_item(
                    item_meta,
                    row_files,
                    selected_variant_id=row.get("variant_id"),
                    compact_selected=False,
                    item_index=row_idx,
                )
                if primary_media_obj is None:
                    primary_media_obj = m_obj
                    primary_kf_info = kf_info
                    primary_asr_info = asr_info
                ok_item_count += 1
                bundle_items_manifest.append(
                    {
                        "index": row_idx,
                        "status": "ok",
                        "media": m_obj,
                        "keyframes": kf_info,
                        "asr_audio": asr_info,
                    }
                )
            if primary_media_obj is None:
                raise DownloadError("download_media returned no saved media files")
            if failed_item_count > 0:
                bundle_status = "partial"
                partial_warn = (
                    f"Partial bundle: {failed_item_count} of {len(bundle_items_manifest)} "
                    f"item(s) failed to download; {ok_item_count} usable item(s) retained."
                )
                if partial_warn not in bundle_warnings:
                    bundle_warnings.append(partial_warn)
            media_obj = primary_media_obj
            keyframes_info = primary_kf_info
            asr_audio_info = primary_asr_info
        else:
            dl_files = dl_result.get("files") if isinstance(dl_result.get("files"), list) else []
            if not dl_files:
                raise DownloadError("download_media returned no saved media files")
            media_obj, keyframes_info, asr_audio_info = _process_downloaded_item(
                target_item,
                dl_files,
                selected_variant_id=dl_result.get("variant_id"),
                compact_selected=bool(chosen_variant is not None and variant_id is None and target_item.get("type") == "video"),
                asr_audio_only=asr_audio_only_selected,
                item_index=None,
            )

        pre_manifest_bytes = _compute_dir_bytes(stage_dir)
        if pre_manifest_bytes > max_bundle_bytes:
            raise DownloadError(
                f"Staged bundle ({pre_manifest_bytes} bytes) exceeds max_bundle_bytes ({max_bundle_bytes} bytes)",
                code="BUNDLE_SIZE_LIMIT_EXCEEDED",
                category="resource_limit",
                retryable=False,
            )

        manifest: dict[str, Any] = {
            "bundle_schema_version": BUNDLE_SCHEMA_VERSION,
            "status": bundle_status,
            "honesty": {
                "semantic_video_understanding_executed": False,
                "asr_transcription_executed": False,
                "zero_online_ai_tokens": True,
                "zero_server_media_proxy": True,
            },
            "provenance": {
                "platform": digest.get("platform"),
                "content_id": digest.get("content_id"),
                "source_url": redact_sensitive(str(digest.get("source_url") or ""), extra_secrets=extra_secrets),
                "title": digest.get("title"),
                "description": digest.get("description"),
                "author": digest.get("author"),
                "published_at": digest.get("published_at"),
                "statistics": digest.get("statistics"),
                "tags": digest.get("tags"),
                "parse_api_calls": parse_calls,
                "resolve_api_calls": resolve_calls,
                "refresh_api_calls": refresh_calls,
            },
            "capabilities_probed": {
                "ffmpeg_available": tools["ffmpeg_available"],
                "ffprobe_available": tools["ffprobe_available"],
                "allow_ffmpeg": allow_ffmpeg,
            },
            "limits": {
                "max_bundle_bytes": max_bundle_bytes,
                "max_asr_wav_bytes": max_asr_wav_bytes,
                "total_bundle_bytes": pre_manifest_bytes,
            },
            "media": media_obj,
            **(
                {
                    "all_items": True,
                    "item_count": len(bundle_items_manifest),
                    "ok_item_count": ok_item_count,
                    "failed_item_count": failed_item_count,
                    "items": bundle_items_manifest,
                }
                if bundle_items_manifest is not None
                else {}
            ),
            "subtitles": {
                "count": len(subtitle_records),
                "tracks": subtitle_records,
            },
            "keyframes": keyframes_info,
            "asr_audio": asr_audio_info,
            **({"warnings": bundle_warnings} if bundle_warnings else {}),
            "elapsed_ms": int((time.monotonic() - t0) * 1000),
        }

        _assert_manifest_sanitized(manifest)
        staged_manifest = resolve_jailed_path(stage_dir, "manifest.json", allow_subdirs=False)
        tmp_manifest = resolve_jailed_path(stage_dir, ".manifest.json.tmp", allow_subdirs=False)
        tmp_manifest.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        os.replace(tmp_manifest, staged_manifest)

        final_stage_bytes = _compute_dir_bytes(stage_dir)
        if final_stage_bytes > max_bundle_bytes:
            raise DownloadError(
                f"Staged bundle ({final_stage_bytes} bytes) exceeds max_bundle_bytes ({max_bundle_bytes} bytes)",
                code="BUNDLE_SIZE_LIMIT_EXCEEDED",
                category="resource_limit",
                retryable=False,
            )

        # Atomic commit of staged directory into raw_bundle_dir (with POSIX cross-process
        # lock and unique backup-and-restore on --overwrite so concurrent writers never race).
        with acquire_path_lock(resolved_root, f"bundle:{raw_bundle_dir.name}"):
            if raw_bundle_dir.is_symlink():
                raise SecurityError("Refusing to write into symlinked bundle directory")
            backup_dir: Path | None = None
            if raw_bundle_dir.exists():
                if not overwrite:
                    raise DownloadError(f"Bundle directory already exists (pass --overwrite to replace): {raw_bundle_dir.name}")
                backup_dir = resolve_jailed_path(
                    resolved_root,
                    f".{stem}_old_{os.getpid()}_{secrets.token_hex(4)}_{time.monotonic_ns()}",
                    allow_subdirs=False,
                )
                os.rename(raw_bundle_dir, backup_dir)
            try:
                os.rename(stage_dir, raw_bundle_dir)
                committed = True
            except Exception:
                if backup_dir is not None and backup_dir.exists() and not raw_bundle_dir.exists():
                    try:
                        os.rename(backup_dir, raw_bundle_dir)
                    except OSError:
                        pass
                raise
            if backup_dir is not None and backup_dir.exists():
                if backup_dir.is_dir() and not backup_dir.is_symlink():
                    shutil.rmtree(backup_dir, ignore_errors=True)
                else:
                    backup_dir.unlink(missing_ok=True)
    finally:
        if not committed and stage_dir.exists():
            shutil.rmtree(stage_dir, ignore_errors=True)

    manifest_path = resolve_jailed_path(bundle_dir, "manifest.json", allow_subdirs=False)
    return {
        "bundle_dir": str(bundle_dir),
        "manifest_path": str(manifest_path),
        "manifest": manifest,
    }


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="dokitool-media-bundle",
        description="Optional client-side multimodal raw-material bundle builder (pure stdlib + optional ffmpeg/ffprobe).",
    )
    p.add_argument("url", help="Public share URL or share text.")
    p.add_argument("--api-base", default=os.environ.get("DOKITOOL_API_BASE", DEFAULT_API_BASE))
    p.add_argument("--platform", default=None)
    p.add_argument("--item-id", default=None)
    p.add_argument(
        "--all-items",
        action="store_true",
        help=(
            f"Bundle all items in one /api/parse using each item's default downloadable variant "
            f"(fail-closed if >{MAX_MULTI_ITEM_DOWNLOAD} items; exits 4 with manifest status=partial if some items fail while others succeed)."
        ),
    )
    p.add_argument("--variant-id", default=None)
    p.add_argument("--allow-write", action="store_true", help="Required opt-in for local disk writes.")
    p.add_argument("--output-dir", required=True, help="Jailed local output directory.")
    p.add_argument("--overwrite", action="store_true", help="Allow overwriting existing bundle directory.")
    p.add_argument("--allow-ffmpeg", action="store_true", help="Opt-in local ffmpeg/ffprobe for keyframes and ASR WAV.")
    p.add_argument("--no-keyframes", action="store_true", help="Disable scene-cut keyframe extraction.")
    p.add_argument("--prepare-asr-audio", action="store_true", help="Also export 16kHz mono PCM WAV for local ASR.")
    p.add_argument("--no-compact-video", action="store_true", help="Download default highest variant instead of compact <=720p analysis variant.")
    p.add_argument("--max-keyframes", type=int, default=DEFAULT_MAX_KEYFRAMES)
    p.add_argument("--scene-threshold", type=float, default=DEFAULT_SCENE_THRESHOLD)
    p.add_argument("--min-gap-sec", type=float, default=DEFAULT_MIN_GAP_SEC)
    p.add_argument("--max-asr-wav-bytes", type=int, default=DEFAULT_MAX_ASR_WAV_BYTES, help=f"Max 16kHz mono PCM WAV bytes (default: {DEFAULT_MAX_ASR_WAV_BYTES}, hard cap: {HARD_MAX_ASR_WAV_BYTES}).")
    p.add_argument(
        "--max-bundle-bytes",
        type=int,
        default=DEFAULT_MAX_BUNDLE_BYTES,
        help=(
            f"Max total staged bundle bytes (default: {DEFAULT_MAX_BUNDLE_BYTES}, hard cap: {HARD_MAX_BUNDLE_BYTES}; "
            "manifest limits.total_bundle_bytes records media and derivative bytes before writing manifest.json)."
        ),
    )
    p.add_argument("--subtitle-lang", default=None)
    p.add_argument("--no-subtitles", action="store_true")
    p.add_argument(
        "--client-parse",
        choices=CLIENT_PARSE_MODES,
        default=None,
        help="Client-egress cooperative parsing for YouTube/TikTok: auto (default), only, or off (env: DOKITOOL_AGENT_CLIENT_PARSE).",
    )
    p.add_argument("--no-proxy", action="store_true")
    return p


def main(argv: list[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    for tok in raw_argv:
        if tok in ("--token", "-t") or tok.startswith("--token="):
            print("error: Passing --token/-t via argv is forbidden; set DOKITOOL_API_TOKEN in env.", file=sys.stderr)
            return 2
    args = _build_parser().parse_args(raw_argv)
    client: DokiToolClient | None = None
    try:
        api_base = validate_api_base(args.api_base)
        client_parse_mode = load_client_parse_mode(args.client_parse)
        client = DokiToolClient(
            api_base=api_base,
            token=None,
            no_proxy=args.no_proxy,
            client_parse_mode=client_parse_mode,
        )
        res = build_multimodal_bundle(
            client,
            args.url,
            Path(args.output_dir),
            allow_write=args.allow_write,
            allow_ffmpeg=args.allow_ffmpeg,
            overwrite=args.overwrite,
            platform=args.platform,
            item_id=args.item_id,
            all_items=args.all_items,
            variant_id=args.variant_id,
            prefer_compact_video=not args.no_compact_video,
            extract_keyframes=not args.no_keyframes,
            prepare_asr_audio=args.prepare_asr_audio,
            include_subtitles=not args.no_subtitles,
            subtitle_lang=args.subtitle_lang,
            max_keyframes=args.max_keyframes,
            scene_threshold=args.scene_threshold,
            min_gap_sec=args.min_gap_sec,
            max_asr_wav_bytes=args.max_asr_wav_bytes,
            max_bundle_bytes=args.max_bundle_bytes,
        )
        print(json.dumps(res["manifest"], indent=2, ensure_ascii=False))
        if res["manifest"].get("status") == "partial":
            return 4
        return 0
    except DokiToolAuthError as exc:
        print(f"error: {redact_sensitive(str(exc))}", file=sys.stderr)
        return 3
    except FileLockTimeoutError as exc:
        print(f"error: {redact_sensitive(str(exc))}", file=sys.stderr)
        print(f"hint: {redact_sensitive(exc.next_step)}", file=sys.stderr)
        return 1
    except (SecurityError, DownloadError, DokiToolAPIError, ValueError) as exc:
        print(f"error: {redact_sensitive(str(exc))}", file=sys.stderr)
        return 1
    finally:
        if client is not None:
            client.close()


if __name__ == "__main__":
    raise SystemExit(main())

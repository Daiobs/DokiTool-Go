#!/usr/bin/env node
/**
 * Zero-dependency ISO BMFF (MP4/M4A) track inspector + optional ffprobe cross-verifier.
 *
 * Prevents silent video-only MP4 files from falsely passing muxed audio+video checks
 * merely because they start with a valid `ftyp` box.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONTAINER_BOXES = new Set(["moov", "trak", "mdia", "minf", "edts", "udta"]);

/**
 * Recursively parses ISO BMFF boxes to extract `hdlr` handler_type tags (e.g. `vide`, `soun`)
 * and verifies top-level `ftyp` presence. Pure Node stdlib; deterministic in all environments.
 */
export function inspectIsoBmffBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) {
    return { validFtyp: false, handlers: [], hasVideo: false, hasAudio: false };
  }
  const handlers = [];
  let validFtyp = false;

  function walk(start, end, depth) {
    if (depth > 8) return;
    let off = start;
    while (off + 8 <= end) {
      let size = buf.readUInt32BE(off);
      const type = buf.toString("ascii", off + 4, off + 8);
      let headerSize = 8;
      if (size === 1) {
        if (off + 16 > end) break;
        const hi = buf.readUInt32BE(off + 8);
        const lo = buf.readUInt32BE(off + 12);
        size = hi * 2 ** 32 + lo;
        headerSize = 16;
      } else if (size === 0) {
        size = end - off;
      }
      if (size < headerSize || off + size > end) break;
      const boxEnd = off + size;
      if (depth === 0 && type === "ftyp") {
        validFtyp = true;
      } else if (type === "hdlr") {
        // FullBox: 4 bytes version/flags + 4 bytes pre_defined + 4 bytes handler_type
        if (off + headerSize + 12 <= boxEnd) {
          handlers.push(buf.toString("ascii", off + headerSize + 8, off + headerSize + 12));
        }
      } else if (CONTAINER_BOXES.has(type)) {
        walk(off + headerSize, boxEnd, depth + 1);
      }
      off = boxEnd;
    }
  }

  walk(0, buf.length, 0);
  const uniqueHandlers = [...new Set(handlers)];
  return {
    validFtyp,
    handlers: uniqueHandlers,
    hasVideo: uniqueHandlers.includes("vide"),
    hasAudio: uniqueHandlers.includes("soun"),
  };
}

/**
 * Probes an MP4/M4A file on disk via pure-Node ISO BMFF parsing AND cross-verifies
 * with `ffprobe` when available on PATH.
 */
export function probeMediaFile(filePath, { requireFfprobe = false } = {}) {
  const buf = fs.readFileSync(filePath);
  const iso = inspectIsoBmffBuffer(buf);
  let ffprobe = null;
  let probeBackend = "isobmff";

  try {
    const raw = execFileSync(
      "ffprobe",
      [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_type,codec_name,width,height,sample_rate,channels",
        "-of",
        "json",
        filePath,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000 },
    );
    const parsed = JSON.parse(raw);
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const video = streams
      .filter((s) => s.codec_type === "video")
      .map((s) => ({ codec: s.codec_name || "", width: s.width ?? null, height: s.height ?? null }));
    const audio = streams
      .filter((s) => s.codec_type === "audio")
      .map((s) => ({
        codec: s.codec_name || "",
        sampleRate: s.sample_rate ? Number(s.sample_rate) : null,
        channels: s.channels ?? null,
      }));
    ffprobe = {
      streamCount: streams.length,
      video,
      audio,
      hasVideo: video.length > 0,
      hasAudio: audio.length > 0,
    };
    probeBackend = "ffprobe+isobmff";
  } catch (err) {
    if (err?.code === "ENOENT" && !requireFfprobe) {
      ffprobe = null;
    } else if (requireFfprobe) {
      throw new Error(`ffprobe verification failed for ${path.basename(filePath)}: ${err?.message || err}`);
    } else {
      ffprobe = { error: String(err?.message || err).slice(0, 160), hasVideo: false, hasAudio: false };
      probeBackend = "ffprobe_error+isobmff";
    }
  }

  // Fail closed: when ffprobe ran, BOTH ISO BMFF and ffprobe must agree on video/audio presence.
  const hasVideo = ffprobe ? iso.hasVideo && ffprobe.hasVideo : iso.hasVideo;
  const hasAudio = ffprobe ? iso.hasAudio && ffprobe.hasAudio : iso.hasAudio;

  return {
    bytes: buf.length,
    validFtyp: iso.validFtyp,
    handlers: iso.handlers,
    hasVideo,
    hasAudio,
    probeBackend,
    ffprobe,
  };
}

export function assertMuxedAudioVideoMp4(filePath, label = "muxed MP4") {
  const info = probeMediaFile(filePath);
  if (!info.validFtyp) {
    throw new Error(`${label}: missing valid ISO BMFF ftyp header`);
  }
  if (!info.hasVideo || !info.hasAudio) {
    throw new Error(
      `${label}: expected BOTH video and audio tracks (got hasVideo=${info.hasVideo}, hasAudio=${info.hasAudio}, backend=${info.probeBackend}, handlers=${JSON.stringify(info.handlers)})`,
    );
  }
  return info;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: node scripts/media-probe.mjs <media-file>");
    process.exit(2);
  }
  console.log(JSON.stringify(probeMediaFile(target), null, 2));
}

import * as defaultMediabunny from "mediabunny";
import {
  createHlsSegmentPrefetcher,
  type HlsPrefetchConfig,
  type HlsPrefetcherStats,
} from "./hlsPrefetcher";
import { isWhitelistedMediaUrl } from "./hostWhitelist";
import {
  ExtensionDownloadError,
  ensureOpfsQuotaAvailable,
  isAbortLikeError,
  throwIfAborted,
  type OpfsSinkLike,
  type OpfsStorageLike,
} from "./opfsStreamTransfer";
import type {
  OffscreenDownloadSpec,
  OffscreenHlsOptions,
  QualityPreference,
} from "./protocol";

/** Hard cap for any single HLS master or media playlist (2 MiB). */
export const MAX_HLS_MANIFEST_BYTES = 2 * 1024 * 1024;
/** Hard cap on total HTTP requests executed per adaptive HLS task. */
export const MAX_HLS_HTTP_REQUESTS = 2_500;
/** Hard cap on total bytes fetched across all playlists, keys, and media segments (8 GiB). */
export const MAX_HLS_TOTAL_BYTES = 8 * 1024 * 1024 * 1024;
/** Hard cap on VOD media playlist duration (4 hours). */
export const MAX_HLS_VOD_DURATION_SECONDS = 4 * 3600;
/** Exact required byte length for RFC 8216 AES-128 decryption keys. */
export const MAX_HLS_AES128_KEY_BYTES = 16;
/** Safety OPFS quota floor when adaptive HLS final size is unknown upfront (64 MiB). */
export const DEFAULT_UNKNOWN_HLS_QUOTA_BYTES = 64 * 1024 * 1024;
/** Default per-request stall timeout for HLS fetches. */
export const DEFAULT_HLS_STALL_TIMEOUT_MS = 30_000;
/** Memory cap if StreamTarget is unavailable and BufferTarget fallback must be used. */
export const DEFAULT_MAX_HLS_BUFFER_TARGET_BYTES = 256 * 1024 * 1024;

export const HLS_STATUS_PARSING = "正在解析自适应 HLS 轨道...";
export const HLS_STATUS_REMUXING = "正在无损封装 HLS 为 MP4...";

export interface HlsPlaylistInspection {
  isMaster: boolean;
  hasMediaGroup: boolean;
  hasDiscontinuity: boolean;
  hasAes128: boolean;
  hasDrmSessionKey: boolean;
  keyUrls: string[];
  durationSeconds: number;
  requiresMediabunny: boolean;
}

export interface HlsProgressReporter {
  (
    update: {
      status?: "downloading" | "muxing" | "saving";
      statusText: string;
      loaded: number;
      total: number;
      totalIsExact?: boolean;
      percent?: number;
      speed?: number;
      routeSwitched?: boolean;
    },
    force?: boolean,
  ): void;
}

export interface ExecuteAdaptiveHlsMuxParams {
  taskId: string;
  spec: OffscreenDownloadSpec;
  signal: AbortSignal;
  fetchFn: typeof fetch;
  opfsStorage: OpfsStorageLike | StorageManager | null | undefined;
  openOpfsSink: (
    taskId: string,
    mimeType?: string,
    tag?: string,
  ) => Promise<OpfsSinkLike>;
  reportProgress: HlsProgressReporter;
  handoffSinkAndWaitRelease: (params: {
    taskId: string;
    spec: OffscreenDownloadSpec;
    sink: OpfsSinkLike;
    signal: AbortSignal;
    reportProgress: HlsProgressReporter;
  }) => Promise<void>;
  allowedOrigins?: string[];
  mediabunnyMod?: Record<string, unknown> | null;
  stallTimeoutMs?: number;
  maxRequests?: number;
  maxTotalBytes?: number;
  maxDurationSeconds?: number;
  prefetchConfig?: HlsPrefetchConfig;
  onPrefetcherStats?: (stats: HlsPrefetcherStats) => void;
  onEnterTask?: () => void;
  onExitTask?: () => void;
}

interface HlsTrackLike {
  id: number | string;
  type?: string;
  codec?: string | null;
  displayWidth?: number;
  displayHeight?: number;
  codedWidth?: number;
  codedHeight?: number;
  getDisplayWidth?: () => Promise<number | null> | number | null;
  getDisplayHeight?: () => Promise<number | null> | number | null;
  getCodedWidth?: () => Promise<number | null> | number | null;
  getCodedHeight?: () => Promise<number | null> | number | null;
  getCodec?: () => Promise<string | null> | string | null;
  getBitrate?: () => Promise<number | null> | number | null;
  getDisposition?: () => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  hasOnlyKeyPackets?: () => Promise<boolean> | boolean;
  hasPairableAudioTrack?: () => Promise<boolean> | boolean;
  getPairableAudioTracks?: () => Promise<HlsTrackLike[]> | HlsTrackLike[];
  isLive?: () => Promise<boolean> | boolean;
}

export interface SelectedAdaptiveHlsTracks {
  videoTrack: HlsTrackLike | null;
  audioTrack: HlsTrackLike | null;
  isAudioOnly: boolean;
}

function parseHlsAttributeList(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=("([^"]*)"|[^,\r\n]*)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const key = match[1].toUpperCase();
    const val = match[3] !== undefined ? match[3] : match[2].trim();
    attrs[key] = val;
  }
  return attrs;
}

function isAllowedKeyTransportOrigin(
  parsedUrl: URL,
  allowedOrigins?: string[],
): boolean {
  if (parsedUrl.protocol === "https:") return true;
  if (
    parsedUrl.protocol === "http:" &&
    (parsedUrl.hostname === "127.0.0.1" || parsedUrl.hostname === "localhost") &&
    Array.isArray(allowedOrigins) &&
    allowedOrigins.includes(parsedUrl.origin)
  ) {
    return true;
  }
  return false;
}

function isLikelyPlaylistUrl(rawUrl: string): boolean {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase();
    return pathname.endsWith(".m3u8") || pathname.endsWith(".m3u");
  } catch {
    return /\.m3u8?(?:$|[?#])/i.test(rawUrl);
  }
}

function isLikelyPlaylistContentType(contentType: string): boolean {
  const ct = contentType.split(";")[0].trim().toLowerCase();
  return (
    ct === "application/vnd.apple.mpegurl" ||
    ct === "application/x-mpegurl" ||
    ct === "audio/mpegurl" ||
    ct === "audio/x-mpegurl"
  );
}

/**
 * Inspects an HLS master or media playlist and enforces strict fail-closed security
 * and bounded-VOD invariants before handing bytes to Mediabunny.
 */
export function inspectHlsPlaylistText(
  text: string,
  baseUrl: string,
  options?: {
    allowedOrigins?: string[];
    maxDurationSeconds?: number;
  },
): HlsPlaylistInspection {
  const cleaned = text.replace(/^\uFEFF/, "");
  if (!cleaned.trimStart().startsWith("#EXTM3U")) {
    throw new ExtensionDownloadError("HLS 清单格式无效（缺少 #EXTM3U 文件头）", {
      code: "HLS_INVALID_MANIFEST",
    });
  }

  const allowedOrigins = options?.allowedOrigins;
  const maxDurationSeconds =
    options?.maxDurationSeconds ?? MAX_HLS_VOD_DURATION_SECONDS;

  const isMaster =
    /#EXT-X-STREAM-INF\b/i.test(cleaned) ||
    /#EXT-X-I-FRAME-STREAM-INF\b/i.test(cleaned);
  const hasMediaGroup = /#EXT-X-MEDIA:/i.test(cleaned);
  const hasDiscontinuity = /#EXT-X-DISCONTINUITY\b/i.test(cleaned);
  let hasAes128 = false;
  let hasDrmSessionKey = false;
  const keyUrlsSet = new Set<string>();
  let durationSeconds = 0;
  let hasEndList = false;
  let isDeclaredVod = false;

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("#EXT-X-ENDLIST")) {
      hasEndList = true;
      continue;
    }

    if (line.toUpperCase().startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      const playlistType = line.slice("#EXT-X-PLAYLIST-TYPE:".length).trim().toUpperCase();
      if (playlistType === "VOD") {
        isDeclaredVod = true;
      }
      continue;
    }

    if (line.toUpperCase().startsWith("#EXTINF:")) {
      const numPart = line.slice("#EXTINF:".length).split(",")[0].trim();
      const dur = Number.parseFloat(numPart);
      if (Number.isFinite(dur) && dur > 0) {
        durationSeconds += dur;
        if (durationSeconds > maxDurationSeconds) {
          throw new ExtensionDownloadError("HLS 点播时长超过 4 小时安全上限", {
            code: "HLS_DURATION_LIMIT",
          });
        }
      }
      continue;
    }

    const upperLine = line.toUpperCase();
    const isMediaKey = upperLine.startsWith("#EXT-X-KEY:");
    const isSessionKey = !isMediaKey && upperLine.startsWith("#EXT-X-SESSION-KEY:");
    if (isMediaKey || isSessionKey) {
      const prefixLen = isMediaKey
        ? "#EXT-X-KEY:".length
        : "#EXT-X-SESSION-KEY:".length;
      const attrs = parseHlsAttributeList(line.slice(prefixLen));
      const method = (attrs.METHOD || "").trim().toUpperCase();
      if (!method || method === "NONE") {
        continue;
      }
      const keyFormat = (attrs.KEYFORMAT || "identity").trim().toLowerCase();
      const isDrmMethodOrFormat =
        method !== "AES-128" || (keyFormat !== "" && keyFormat !== "identity");
      if (isDrmMethodOrFormat) {
        if (isSessionKey) {
          // Per RFC 8216 §4.3.4.5, EXT-X-SESSION-KEY in a Master Playlist is a preload
          // hint and may coexist with unencrypted variants; record DRM hint without
          // false-rejecting clear variants, while Media Playlist #EXT-X-KEY or opaque
          // demux failures still fail closed with DRM_NOT_SUPPORTED.
          hasDrmSessionKey = true;
          continue;
        }
        throw new ExtensionDownloadError(
          method !== "AES-128"
            ? "该 HLS 视频受 DRM 加密保护，暂不支持下载"
            : "该 HLS 视频受 DRM 加密保护（非标准密钥格式），暂不支持下载",
          { code: "DRM_NOT_SUPPORTED" },
        );
      }
      const rawUri = (attrs.URI || "").trim();
      if (!rawUri) {
        throw new ExtensionDownloadError("HLS AES-128 密钥地址缺失", {
          code: "HLS_KEY_INVALID",
        });
      }
      let resolvedKeyUrl: URL;
      try {
        resolvedKeyUrl = new URL(rawUri, baseUrl);
      } catch {
        throw new ExtensionDownloadError("HLS AES-128 密钥地址无效", {
          code: "HLS_KEY_INVALID",
        });
      }
      if (!isAllowedKeyTransportOrigin(resolvedKeyUrl, allowedOrigins)) {
        throw new ExtensionDownloadError(
          "HLS AES-128 密钥必须通过 HTTPS 安全传输",
          { code: "HLS_INSECURE_KEY_URI" },
        );
      }
      const wl = isWhitelistedMediaUrl(resolvedKeyUrl.href, allowedOrigins);
      if (!wl.allowed) {
        throw new ExtensionDownloadError(
          wl.reason || "HLS 密钥域名不在扩展白名单内，已拦截下载",
          {
            code: "UNWHITELISTED_CDN",
            unwhitelistedHost: wl.hostname || undefined,
          },
        );
      }
      hasAes128 = true;
      keyUrlsSet.add(resolvedKeyUrl.href);
    }
  }

  if (!isMaster && !hasEndList && !isDeclaredVod) {
    throw new ExtensionDownloadError("暂不支持 HLS 直播流下载", {
      code: "HLS_LIVE_NOT_SUPPORTED",
    });
  }

  return {
    isMaster,
    hasMediaGroup,
    hasDiscontinuity,
    hasAes128,
    hasDrmSessionKey,
    keyUrls: Array.from(keyUrlsSet),
    durationSeconds,
    requiresMediabunny:
      isMaster || hasMediaGroup || hasDiscontinuity || hasAes128 || hasDrmSessionKey,
  };
}

function parseSingleByteRangeRequest(
  rangeHeader: string | null | undefined,
): { start: number; end?: number } | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] !== "" ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(start) || start < 0) return null;
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) {
    return null;
  }
  return { start, ...(end !== undefined ? { end } : {}) };
}

interface ValidatedContentRange {
  start: number;
  end: number;
  total: number | null;
  expectedBytes: number;
}

function validate206ContentRangeAlignment(
  requested: { start: number; end?: number },
  contentRangeHeader: string | null,
): ValidatedContentRange {
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(
    (contentRangeHeader || "").trim(),
  );
  if (!match) {
    throw new ExtensionDownloadError("分片服务器返回了无效的 Content-Range 头", {
      code: "HLS_RANGE_MISMATCH",
    });
  }
  const actualStart = Number(match[1]);
  const actualEnd = Number(match[2]);
  const declaredTotal = match[3] === "*" ? null : Number(match[3]);
  if (
    !Number.isSafeInteger(actualStart) ||
    !Number.isSafeInteger(actualEnd) ||
    actualEnd < actualStart ||
    (declaredTotal !== null &&
      (!Number.isSafeInteger(declaredTotal) || actualEnd >= declaredTotal))
  ) {
    throw new ExtensionDownloadError("分片服务器返回了非法的 Content-Range 区间", {
      code: "HLS_RANGE_MISMATCH",
    });
  }
  if (actualStart !== requested.start) {
    throw new ExtensionDownloadError(
      `分片服务器返回了不匹配的起始字节偏移（预期 ${requested.start}，实际 ${actualStart}）`,
      { code: "HLS_RANGE_MISMATCH" },
    );
  }
  if (requested.end !== undefined && actualEnd > requested.end) {
    throw new ExtensionDownloadError("分片服务器返回了超出请求区间的字节范围", {
      code: "HLS_RANGE_MISMATCH",
    });
  }
  if (
    requested.end !== undefined &&
    actualEnd < requested.end &&
    (declaredTotal === null || actualEnd + 1 < declaredTotal)
  ) {
    throw new ExtensionDownloadError("分片服务器返回了不完整的 206 字节范围", {
      code: "HLS_RANGE_MISMATCH",
    });
  }
  return {
    start: actualStart,
    end: actualEnd,
    total: declaredTotal,
    expectedBytes: actualEnd - actualStart + 1,
  };
}

function videoCodecRankForMp4(codec: string | null | undefined): number {
  const c = (codec || "").trim().toLowerCase();
  if (c === "avc" || c.startsWith("avc1") || c === "h264") return 4;
  if (c === "hevc" || c.startsWith("hvc1") || c.startsWith("hev1")) return 3;
  if (c === "av1" || c.startsWith("av01")) return 2;
  if (c === "vp9" || c.startsWith("vp09")) return 1;
  return 0;
}

async function resolveTrackCodec(track: HlsTrackLike): Promise<string | null> {
  if (typeof track.getCodec === "function") {
    const val = await track.getCodec();
    if (typeof val === "string" && val.trim()) return val.trim().toLowerCase();
  }
  if (typeof track.codec === "string" && track.codec.trim()) {
    return track.codec.trim().toLowerCase();
  }
  return null;
}

async function resolveTrackDimensions(
  track: HlsTrackLike,
): Promise<{ width: number; height: number }> {
  const safeNum = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  let w = 0;
  let h = 0;
  if (typeof track.getDisplayWidth === "function") {
    w = safeNum(await track.getDisplayWidth());
  } else {
    try {
      w = safeNum(track.displayWidth);
    } catch {
      w = 0;
    }
  }
  if (typeof track.getDisplayHeight === "function") {
    h = safeNum(await track.getDisplayHeight());
  } else {
    try {
      h = safeNum(track.displayHeight);
    } catch {
      h = 0;
    }
  }
  if (!w && typeof track.getCodedWidth === "function") {
    w = safeNum(await track.getCodedWidth());
  } else if (!w) {
    try {
      w = safeNum(track.codedWidth);
    } catch {
      w = 0;
    }
  }
  if (!h && typeof track.getCodedHeight === "function") {
    h = safeNum(await track.getCodedHeight());
  } else if (!h) {
    try {
      h = safeNum(track.codedHeight);
    } catch {
      h = 0;
    }
  }
  return { width: w, height: h };
}

async function resolveTrackBitrate(track: HlsTrackLike): Promise<number> {
  if (typeof track.getBitrate === "function") {
    const val = await track.getBitrate();
    if (typeof val === "number" && Number.isFinite(val) && val > 0) return val;
  }
  return 0;
}

async function resolveAudioDispositionScore(track: HlsTrackLike): Promise<number> {
  if (typeof track.getDisposition !== "function") return 0;
  const disp = await track.getDisposition();
  if (!disp || typeof disp !== "object") return 0;
  let score = 0;
  if (disp.default === true) score += 4;
  if (disp.original === true) score += 2;
  if (disp.dub === true || disp.comment === true || disp.descriptions === true) {
    score -= 3;
  }
  return score;
}

async function pickBestAudioTrack(
  candidates: HlsTrackLike[],
  preferredRepId?: string,
): Promise<HlsTrackLike | null> {
  if (candidates.length === 0) return null;
  if (preferredRepId) {
    const exact = candidates.find((t) => String(t.id) === preferredRepId);
    if (exact) return exact;
  }
  const scored = await Promise.all(
    candidates.map(async (track, idx) => ({
      track,
      idx,
      dispScore: await resolveAudioDispositionScore(track),
      bitrate: await resolveTrackBitrate(track),
    })),
  );
  scored.sort(
    (a, b) =>
      b.dispScore - a.dispScore || b.bitrate - a.bitrate || a.idx - b.idx,
  );
  return scored[0]?.track ?? null;
}

/**
 * Deterministic Q3 adaptive HLS track & audio-pairing selector:
 * - Rejects live tracks (`isLive() === true`)
 * - Excludes trick-play keyframe-only video tracks (`hasOnlyKeyPackets() === true`)
 * - Filters strictly to MP4 lossless-copyable codecs
 * - NEVER silently drops audio to chase a higher silent video rendition
 * - Honors `preferredHeight`, `qualityPreference` (`best` / `1080p` / `audio`), and bitrate tie-breaking
 */
export async function selectAdaptiveHlsTracks(params: {
  videoTracks: HlsTrackLike[];
  audioTracks: HlsTrackLike[];
  supportedVideoCodecs: ReadonlySet<string>;
  supportedAudioCodecs: ReadonlySet<string>;
  hlsOptions?: OffscreenHlsOptions;
}): Promise<SelectedAdaptiveHlsTracks> {
  const {
    videoTracks,
    audioTracks,
    supportedVideoCodecs,
    supportedAudioCodecs,
    hlsOptions,
  } = params;

  const copyableAudios: HlsTrackLike[] = [];
  for (const aTrack of audioTracks) {
    if (typeof aTrack.isLive === "function" && (await aTrack.isLive())) {
      throw new ExtensionDownloadError("暂不支持 HLS 直播流下载", {
        code: "HLS_LIVE_NOT_SUPPORTED",
      });
    }
    const codec = await resolveTrackCodec(aTrack);
    if (codec && supportedAudioCodecs.has(codec)) {
      copyableAudios.push(aTrack);
    }
  }

  const qualityPreference: QualityPreference =
    hlsOptions?.qualityPreference ?? "best";

  if (qualityPreference === "audio") {
    const chosenAudio = await pickBestAudioTrack(
      copyableAudios,
      hlsOptions?.audioRepresentationId,
    );
    if (!chosenAudio) {
      throw new ExtensionDownloadError("未找到可无损封装的 HLS 音频轨", {
        code: "HLS_NO_COPYABLE_TRACKS",
      });
    }
    return {
      videoTrack: null,
      audioTrack: chosenAudio,
      isAudioOnly: true,
    };
  }

  interface VideoCandidate {
    track: HlsTrackLike;
    index: number;
    codec: string;
    width: number;
    height: number;
    shortEdge: number;
    pixelArea: number;
    bitrate: number;
    pairableAudios: HlsTrackLike[];
  }

  const videoCandidates: VideoCandidate[] = [];
  let sawAnyVideoTrack = false;
  let sawAnyPairableApi = false;

  for (let i = 0; i < videoTracks.length; i++) {
    const vTrack = videoTracks[i];
    sawAnyVideoTrack = true;
    if (typeof vTrack.isLive === "function" && (await vTrack.isLive())) {
      throw new ExtensionDownloadError("暂不支持 HLS 直播流下载", {
        code: "HLS_LIVE_NOT_SUPPORTED",
      });
    }
    if (
      typeof vTrack.hasOnlyKeyPackets === "function" &&
      (await vTrack.hasOnlyKeyPackets())
    ) {
      continue;
    }
    const codec = await resolveTrackCodec(vTrack);
    if (!codec || !supportedVideoCodecs.has(codec)) {
      continue;
    }
    let pairableAudios: HlsTrackLike[] = [];
    if (typeof vTrack.getPairableAudioTracks === "function") {
      sawAnyPairableApi = true;
      const rawPairables = await vTrack.getPairableAudioTracks();
      for (const pa of rawPairables || []) {
        const paCodec = await resolveTrackCodec(pa);
        if (paCodec && supportedAudioCodecs.has(paCodec)) {
          pairableAudios.push(pa);
        }
      }
    }
    const { width: w, height: h } = await resolveTrackDimensions(vTrack);
    const shortEdge = w > 0 && h > 0 ? Math.min(w, h) : h || w;
    videoCandidates.push({
      track: vTrack,
      index: i,
      codec,
      width: w,
      height: h,
      shortEdge,
      pixelArea: w > 0 && h > 0 ? w * h : h * h,
      bitrate: await resolveTrackBitrate(vTrack),
      pairableAudios,
    });
  }

  if (videoCandidates.length === 0) {
    if (!sawAnyVideoTrack && copyableAudios.length > 0) {
      const chosenAudio = await pickBestAudioTrack(
        copyableAudios,
        hlsOptions?.audioRepresentationId,
      );
      if (chosenAudio) {
        return { videoTrack: null, audioTrack: chosenAudio, isAudioOnly: true };
      }
    }
    throw new ExtensionDownloadError(
      "未找到可无损封装为 MP4 的 HLS 视频轨道",
      { code: "HLS_NO_COPYABLE_TRACKS" },
    );
  }

  // Never silently drop audio to pick a higher-resolution silent rendition
  const anyWithAudio = videoCandidates.some((c) => c.pairableAudios.length > 0);
  const pool = anyWithAudio
    ? videoCandidates.filter((c) => c.pairableAudios.length > 0)
    : videoCandidates;

  const compareBestDesc = (a: VideoCandidate, b: VideoCandidate): number =>
    b.shortEdge - a.shortEdge ||
    b.pixelArea - a.pixelArea ||
    b.bitrate - a.bitrate ||
    videoCodecRankForMp4(b.codec) - videoCodecRankForMp4(a.codec) ||
    a.index - b.index;

  let chosen: VideoCandidate | undefined;

  if (hlsOptions?.videoRepresentationId) {
    chosen = pool.find(
      (c) => String(c.track.id) === hlsOptions.videoRepresentationId,
    );
  }

  const prefHeight =
    typeof hlsOptions?.preferredHeight === "number" &&
    Number.isFinite(hlsOptions.preferredHeight) &&
    hlsOptions.preferredHeight > 0
      ? hlsOptions.preferredHeight
      : 0;
  const prefBitrate =
    typeof hlsOptions?.preferredBitrate === "number" &&
    Number.isFinite(hlsOptions.preferredBitrate) &&
    hlsOptions.preferredBitrate > 0
      ? hlsOptions.preferredBitrate
      : 0;

  if (!chosen && prefHeight > 0) {
    const dimOf = (c: VideoCandidate): number => c.height || c.shortEdge;
    const within = pool.filter((c) => {
      const d = dimOf(c);
      return d > 0 && d <= prefHeight + 8;
    });
    if (within.length > 0) {
      within.sort((a, b) => {
        const diffA = Math.abs(dimOf(a) - prefHeight);
        const diffB = Math.abs(dimOf(b) - prefHeight);
        if (diffA !== diffB) return diffA - diffB;
        if (prefBitrate > 0) {
          const brDiffA = Math.abs(a.bitrate - prefBitrate);
          const brDiffB = Math.abs(b.bitrate - prefBitrate);
          if (brDiffA !== brDiffB) return brDiffA - brDiffB;
        }
        return compareBestDesc(a, b);
      });
      chosen = within[0];
    } else {
      const above = [...pool].sort(
        (a, b) => dimOf(a) - dimOf(b) || compareBestDesc(a, b),
      );
      chosen = above[0];
    }
  } else if (!chosen && qualityPreference === "1080p") {
    const within1080 = pool.filter((c) => c.shortEdge > 0 && c.shortEdge <= 1088);
    if (within1080.length > 0) {
      within1080.sort(compareBestDesc);
      chosen = within1080[0];
    } else {
      const above = [...pool].sort(
        (a, b) => a.shortEdge - b.shortEdge || compareBestDesc(a, b),
      );
      chosen = above[0];
    }
  }

  if (!chosen) {
    const sorted = [...pool].sort(compareBestDesc);
    chosen = sorted[0];
  }

  const audioPool =
    chosen.pairableAudios.length > 0
      ? chosen.pairableAudios
      : !sawAnyPairableApi
        ? copyableAudios
        : [];
  const chosenAudio = await pickBestAudioTrack(
    audioPool,
    hlsOptions?.audioRepresentationId,
  );

  return {
    videoTrack: chosen.track,
    audioTrack: chosenAudio,
    isAudioOnly: false,
  };
}

interface WrappedSinkWritable {
  stream: WritableStream<unknown>;
  usesRawWritable: boolean;
  forceAbort: (reason?: unknown) => Promise<void>;
}

function createSinkWritableForStreamTarget(
  sink: OpfsSinkLike,
): WrappedSinkWritable {
  const rawWritable = sink.rawWritable as
    | {
        write?: (chunk: unknown) => Promise<void>;
        close?: () => Promise<void>;
        abort?: (reason?: unknown) => Promise<void>;
        getWriter?: () => WritableStreamDefaultWriter<unknown>;
      }
    | undefined;

  if (rawWritable) {
    const hasWrite = typeof rawWritable.write === "function";
    const hasGetWriter = typeof rawWritable.getWriter === "function";
    let underlyingWriter: WritableStreamDefaultWriter<unknown> | null = null;
    const stream = new WritableStream<unknown>({
      start() {
        if (hasGetWriter && !hasWrite) {
          underlyingWriter = rawWritable.getWriter!();
        }
      },
      async write(chunk) {
        if (underlyingWriter) {
          await underlyingWriter.write(chunk);
        } else {
          await rawWritable.write!(chunk);
        }
      },
      async close() {
        if (underlyingWriter) {
          await underlyingWriter.close();
          try {
            underlyingWriter.releaseLock();
          } catch {
            // Ignore
          }
          underlyingWriter = null;
        } else if (typeof rawWritable.close === "function") {
          await rawWritable.close();
        }
      },
      async abort(reason) {
        if (underlyingWriter) {
          await underlyingWriter.abort(reason);
          try {
            underlyingWriter.releaseLock();
          } catch {
            // Ignore
          }
          underlyingWriter = null;
        } else if (typeof rawWritable.abort === "function") {
          await rawWritable.abort(reason);
        }
      },
    });
    return {
      stream,
      usesRawWritable: true,
      async forceAbort(reason) {
        try {
          if (underlyingWriter) {
            await underlyingWriter.abort(reason);
            try {
              underlyingWriter.releaseLock();
            } catch {
              // Ignore
            }
            underlyingWriter = null;
          } else if (typeof rawWritable.abort === "function") {
            await rawWritable.abort(reason);
          }
        } catch {
          // Ignore teardown errors
        }
      },
    };
  }

  const stream = new WritableStream<unknown>({
    async write(chunk) {
      if (chunk instanceof Uint8Array) {
        await sink.write(chunk);
        return;
      }
      if (chunk && typeof chunk === "object") {
        const c = chunk as { data?: unknown; position?: unknown };
        const bytes =
          c.data instanceof Uint8Array
            ? c.data
            : c.data instanceof ArrayBuffer
              ? new Uint8Array(c.data)
              : ArrayBuffer.isView(c.data)
                ? new Uint8Array(c.data.buffer, c.data.byteOffset, c.data.byteLength)
                : null;
        if (!bytes) return;
        if (
          typeof c.position === "number" &&
          Number.isFinite(c.position) &&
          c.position >= 0 &&
          typeof sink.writeAt === "function"
        ) {
          await sink.writeAt(c.position, bytes);
        } else {
          await sink.write(bytes);
        }
      }
    },
  });

  return {
    stream,
    usesRawWritable: false,
    async forceAbort() {
      // No-op: sink.cleanup() handles teardown
    },
  };
}

function readStreamWithByteCap(
  resp: Response,
  signal: AbortSignal,
  stallTimeoutMs: number,
  maxBytes: number,
  maxBytesError: string,
): Promise<Uint8Array<ArrayBuffer>> {
  return (async (): Promise<Uint8Array<ArrayBuffer>> => {
    const body = resp.body;
    if (!body) {
      const ab = await resp.arrayBuffer();
      const buf = new Uint8Array(ab);
      if (buf.byteLength > maxBytes) {
        throw new ExtensionDownloadError(maxBytesError, {
          code: "HLS_SIZE_LIMIT",
        });
      }
      return buf;
    }
    const reader = body.getReader();
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        throwIfAborted(signal);
        let timer: ReturnType<typeof setTimeout> | null = null;
        let timeoutErr: ExtensionDownloadError | null = null;
        const readPromise = reader.read();
        const timeoutPromise = new Promise<never>((_res, rej) => {
          timer = setTimeout(() => {
            timeoutErr = new ExtensionDownloadError("HLS 清单读取超时，请重试", {
              code: "HLS_TIMEOUT",
            });
            void readPromise.catch(() => {});
            rej(timeoutErr);
            void reader.cancel(timeoutErr).catch(() => {});
          }, stallTimeoutMs);
        });
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await Promise.race([readPromise, timeoutPromise]);
        } finally {
          if (timer !== null) clearTimeout(timer);
        }
        if (timeoutErr) {
          throw timeoutErr;
        }
        if (chunk.done) break;
        if (chunk.value && chunk.value.byteLength > 0) {
          total += chunk.value.byteLength;
          if (total > maxBytes) {
            void reader.cancel().catch(() => {});
            throw new ExtensionDownloadError(maxBytesError, {
              code: "HLS_SIZE_LIMIT",
            });
          }
          parts.push(chunk.value.slice());
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore
      }
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    return out;
  })();
}

interface MediabunnyHlsModuleLike {
  HLS_FORMATS: unknown[];
  Input: new (opts: { source: unknown; formats: unknown[] }) => {
    getVideoTracks(): Promise<HlsTrackLike[]>;
    getAudioTracks(): Promise<HlsTrackLike[]>;
    dispose(): void;
  };
  UrlSource: new (
    url: string,
    opts?: {
      fetchFn?: typeof fetch;
      maxCacheSize?: number;
      parallelism?: number;
      getRetryDelay?: (attempt: number) => number | null;
      handleUnhandledError?: (error: unknown) => void;
    },
  ) => unknown;
  Output: new (opts: { format: unknown; target: unknown }) => {
    finalize(): Promise<void>;
    cancel(): Promise<void>;
  };
  Mp4OutputFormat: new (opts?: { fastStart?: false | "in-memory" | "fragmented" }) => {
    getSupportedVideoCodecs?: () => string[];
    getSupportedAudioCodecs?: () => string[];
  };
  StreamTarget: new (
    writable: WritableStream<unknown>,
    opts?: { chunked?: boolean; chunkSize?: number },
  ) => unknown;
  BufferTarget?: new () => { buffer: ArrayBuffer | null };
  Conversion: {
    init(opts: {
      input: unknown;
      output: unknown;
      tracks?: "all" | "first";
      copy?: { mode: "forced" | "prefer" | "never"; shiftTolerance?: number };
      showWarnings?: boolean;
      video?: (track: HlsTrackLike) => Record<string, unknown>;
      audio?: (track: HlsTrackLike) => Record<string, unknown>;
    }): Promise<{
      isValid: boolean;
      discardedTracks: Array<{ track: HlsTrackLike; reason: string }>;
      utilizedTracks: HlsTrackLike[];
      onProgress?: (progress: number) => void;
      execute(): Promise<void>;
      cancel(): Promise<void>;
    }>;
  };
}

function isNonRetriableFatalHlsError(err: unknown): boolean {
  if (!(err instanceof ExtensionDownloadError)) return false;
  return (
    err.code === "DRM_NOT_SUPPORTED" ||
    err.code === "HLS_LIVE_NOT_SUPPORTED" ||
    err.code === "HLS_DURATION_LIMIT" ||
    err.code === "HLS_INSECURE_KEY_URI" ||
    err.code === "HLS_KEY_INVALID" ||
    err.code === "HLS_LOSSLESS_COPY_UNSUPPORTED" ||
    err.code === "HLS_NO_COPYABLE_TRACKS" ||
    err.code === "HLS_REQUEST_LIMIT" ||
    err.code === "HLS_SIZE_LIMIT" ||
    err.code === "HLS_RANGE_MISMATCH"
  );
}

/**
 * Executes an adaptive or complex HLS VOD download inside the MV3 Offscreen
 * document using locked `mediabunny@1.65.2` lossless stream-copy (`copy: forced`)
 * streaming directly into OPFS.
 *
 * Security & correctness invariants:
 * - Zero `<all_urls>` / zero whitelist relaxation: every master, child playlist,
 *   init segment, media segment, redirect target, and AES-128 key URL is checked
 *   against `isWhitelistedMediaUrl(url, allowedOrigins)` with `credentials: "omit"`
 *   and `referrerPolicy: "no-referrer"`.
 * - Honest redirect boundary (consistent with `opfsStreamTransfer.ts`): WHATWG
 *   Fetch hides `Location` on `redirect: "manual"` (`opaqueredirect`) even for
 *   legitimate CDN 302 hops, so `redirect: "follow"` is used to reject consuming
 *   any unwhitelisted redirect response (`UNWHITELISTED_CDN`) and block any
 *   HTTPS->HTTP AES-128 key downgrade (`HLS_INSECURE_KEY_URI`) with zero cookies/
 *   referer, rather than claiming outbound 302 GET prevention at the socket layer.
 * - Task-level hard caps (`maxRequests`, `maxTotalBytes`) accumulate across all
 *   candidate routes and internal HTTP retries.
 * - Rejects DRM (`SAMPLE-AES*`, non-`identity` `KEYFORMAT`), live streams, and
 *   excessive playlist/byte/request/duration budgets fail-closed.
 * - Never passes `resolveKeyId` to Mediabunny.
 * - Strips open-ended `Range: bytes=0-` on `.m3u8` manifests, verifies `206
 *   Content-Range` alignment + body completeness, and enforces per-chunk stall
 *   timeouts on both manifests and streaming media segments.
 * - Propagates HTTP 403/410 as `MEDIA_URL_EXPIRED` for `specRefresher` 1x refresh.
 * - Verifies `conversion.isValid` and ZERO unintended track discards.
 */
export async function executeAdaptiveHlsMux(
  params: ExecuteAdaptiveHlsMuxParams,
): Promise<void> {
  const {
    taskId,
    spec,
    signal,
    fetchFn,
    opfsStorage,
    openOpfsSink,
    reportProgress,
    handoffSinkAndWaitRelease,
    allowedOrigins,
    mediabunnyMod,
    stallTimeoutMs = DEFAULT_HLS_STALL_TIMEOUT_MS,
    maxRequests = MAX_HLS_HTTP_REQUESTS,
    maxTotalBytes = MAX_HLS_TOTAL_BYTES,
    maxDurationSeconds = MAX_HLS_VOD_DURATION_SECONDS,
    prefetchConfig,
    onPrefetcherStats,
    onEnterTask,
    onExitTask,
  } = params;

  const hlsDisablePrefetchFlag = Boolean(
    (spec.hlsOptions as { disablePrefetch?: boolean } | undefined)
      ?.disablePrefetch,
  );
  const effectivePrefetchConfig: HlsPrefetchConfig = {
    ...prefetchConfig,
    ...(hlsDisablePrefetchFlag ? { enabled: false } : {}),
  };

  const manifestRoutes = spec.routes.map((r) => r.trim()).filter(Boolean);
  if (manifestRoutes.length === 0) {
    throw new ExtensionDownloadError("缺少 HLS 清单地址");
  }

  const mb = (mediabunnyMod ?? defaultMediabunny) as unknown as MediabunnyHlsModuleLike;
  if (
    !mb ||
    typeof mb.Input !== "function" ||
    typeof mb.UrlSource !== "function" ||
    typeof mb.Output !== "function" ||
    typeof mb.Mp4OutputFormat !== "function" ||
    typeof mb.StreamTarget !== "function" ||
    !mb.Conversion ||
    typeof mb.Conversion.init !== "function" ||
    !Array.isArray(mb.HLS_FORMATS)
  ) {
    throw new ExtensionDownloadError("HLS 封装引擎未就绪", {
      code: "HLS_ENGINE_UNAVAILABLE",
    });
  }

  await ensureOpfsQuotaAvailable(
    opfsStorage,
    DEFAULT_UNKNOWN_HLS_QUOTA_BYTES,
    signal,
  );

  onEnterTask?.();
  try {
    let lastErr: unknown;
    // Task-level hard budgets shared across ALL candidate routes and internal retries
    let requestCount = 0;
    let totalBytesFetched = 0;

    for (let routeIdx = 0; routeIdx < manifestRoutes.length; routeIdx++) {
      throwIfAborted(signal);
      const masterUrl = manifestRoutes[routeIdx];
      const knownKeyUrls = new Set<string>();
      let sawDrmSessionKey = false;
      let fatalError: ExtensionDownloadError | null = null;

      const internalAbort = new AbortController();
      const forwardAbort = () => {
        if (!internalAbort.signal.aborted) {
          internalAbort.abort(signal.reason);
        }
      };
      if (signal.aborted) {
        forwardAbort();
      } else {
        signal.addEventListener("abort", forwardAbort, { once: true });
      }

      const failFast = (err: ExtensionDownloadError): never => {
        if (!fatalError) {
          fatalError = err;
        }
        if (!internalAbort.signal.aborted) {
          internalAbort.abort(err);
        }
        throw err;
      };

      const prefetcher = createHlsSegmentPrefetcher({
        fetchFn,
        taskSignal: internalAbort.signal,
        allowedOrigins,
        stallTimeoutMs,
        config: effectivePrefetchConfig,
        tryConsumeRequestBudget: () => {
          if (requestCount + 1 > maxRequests) {
            return false;
          }
          requestCount += 1;
          return true;
        },
        tryAddFetchedBytes: (deltaBytes: number) => {
          if (totalBytesFetched + deltaBytes > maxTotalBytes) {
            return false;
          }
          totalBytesFetched += deltaBytes;
          return true;
        },
        onFatalError: (err) => {
          if (!fatalError) {
            fatalError = err;
          }
          if (!internalAbort.signal.aborted) {
            internalAbort.abort(err);
          }
        },
      });

      const guardedFetch: typeof fetch = async (inputArg, initArg) => {
        throwIfAborted(signal);
        if (fatalError) throw fatalError;

        const rawUrl =
          typeof inputArg === "string"
            ? inputArg
            : inputArg instanceof URL
              ? inputArg.href
              : inputArg.url;

        const preWl = isWhitelistedMediaUrl(rawUrl, allowedOrigins);
        if (!preWl.allowed) {
          failFast(
            new ExtensionDownloadError(
              preWl.reason || "HLS 媒体域名不在扩展白名单内，已拦截下载",
              {
                code: "UNWHITELISTED_CDN",
                unwhitelistedHost: preWl.hostname || undefined,
              },
            ),
          );
        }

        const isKeyRequest = knownKeyUrls.has(rawUrl);
        if (isKeyRequest) {
          let parsedKey: URL;
          try {
            parsedKey = new URL(rawUrl);
          } catch {
            failFast(
              new ExtensionDownloadError("HLS 密钥地址无效", {
                code: "HLS_KEY_INVALID",
              }),
            );
          }
          if (!isAllowedKeyTransportOrigin(parsedKey!, allowedOrigins)) {
            failFast(
              new ExtensionDownloadError(
                "HLS AES-128 密钥必须通过 HTTPS 安全传输",
                { code: "HLS_INSECURE_KEY_URI" },
              ),
            );
          }
        }

        const headers = new Headers(initArg?.headers);
        const playlistUrl = isLikelyPlaylistUrl(rawUrl);
        if (playlistUrl || isKeyRequest) {
          const rangeVal = headers.get("range");
          if (rangeVal && /^bytes=0-$/i.test(rangeVal.trim())) {
            headers.delete("range");
          }
        }
        const sentRange = parseSingleByteRangeRequest(headers.get("range"));

        if (!playlistUrl && !isKeyRequest) {
          const prefetchedResp = await prefetcher.tryServeOrScheduleForeground(
            rawUrl,
            sentRange,
            internalAbort.signal,
          );
          if (fatalError) throw fatalError;
          if (prefetchedResp) {
            return prefetchedResp;
          }
        }

        let resp: Response | null = null;
        let activeReqController: AbortController | null = null;
        let releaseRequestLinks: () => void = () => {};
        let lastNetErr: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          throwIfAborted(signal);
          if (fatalError) throw fatalError;
          requestCount += 1;
          if (requestCount > maxRequests) {
            failFast(
              new ExtensionDownloadError("HLS 请求次数超过安全上限", {
                code: "HLS_REQUEST_LIMIT",
              }),
            );
          }
          const reqController = new AbortController();
          const linkAbort = () => reqController.abort(internalAbort.signal.reason);
          if (internalAbort.signal.aborted) {
            linkAbort();
          } else {
            internalAbort.signal.addEventListener("abort", linkAbort, { once: true });
          }
          const extSignal = initArg?.signal;
          const linkExt = () => reqController.abort(extSignal?.reason);
          if (extSignal) {
            if (extSignal.aborted) linkExt();
            else extSignal.addEventListener("abort", linkExt, { once: true });
          }
          let releaseSemaphoreSlot: (() => void) | null = null;
          const detachLinks = () => {
            internalAbort.signal.removeEventListener("abort", linkAbort);
            extSignal?.removeEventListener("abort", linkExt);
            if (releaseSemaphoreSlot) {
              const rel = releaseSemaphoreSlot;
              releaseSemaphoreSlot = null;
              rel();
            }
          };
          try {
            releaseSemaphoreSlot = await prefetcher.acquireSlot(
              "high",
              reqController.signal,
            );
          } catch (slotErr) {
            detachLinks();
            if (fatalError) throw fatalError;
            throw slotErr;
          }
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            reqController.abort(
              new ExtensionDownloadError("HLS 网络请求超时，请重试", {
                code: "HLS_TIMEOUT",
              }),
            );
          }, stallTimeoutMs);
          try {
            const candidateResp = await fetchFn(rawUrl, {
              method: "GET",
              headers,
              credentials: "omit",
              referrerPolicy: "no-referrer",
              cache: "no-store",
              redirect: "follow",
              signal: reqController.signal,
            });
            clearTimeout(timer);

            if (candidateResp.status >= 500 && candidateResp.status < 600 && attempt === 0) {
              detachLinks();
              void candidateResp.body?.cancel?.().catch(() => {});
              continue;
            }
            resp = candidateResp;
            activeReqController = reqController;
            releaseRequestLinks = detachLinks;
            break;
          } catch (err) {
            clearTimeout(timer);
            detachLinks();
            if (signal.aborted || fatalError) throw fatalError ?? err;
            const normErr = timedOut
              ? new ExtensionDownloadError("HLS 网络请求超时，请重试", {
                  code: "HLS_TIMEOUT",
                })
              : err;
            lastNetErr = normErr;
            if (attempt === 1) throw normErr;
          }
        }

        if (!resp || !activeReqController) {
          releaseRequestLinks();
          throw lastNetErr instanceof Error
            ? lastNetErr
            : new ExtensionDownloadError("HLS 网络请求失败");
        }

        const abortAndFailFast = (err: ExtensionDownloadError): never => {
          activeReqController!.abort(err);
          releaseRequestLinks();
          void resp!.body?.cancel?.().catch(() => {});
          return failFast(err);
        };

        const finalUrl =
          typeof resp.url === "string" && resp.url.trim()
            ? resp.url.trim()
            : rawUrl;
        const postWl = isWhitelistedMediaUrl(finalUrl, allowedOrigins);
        if (!postWl.allowed) {
          abortAndFailFast(
            new ExtensionDownloadError(
              postWl.reason || "HLS 重定向目标不在扩展白名单内，已拦截下载",
              {
                code: "UNWHITELISTED_CDN",
                unwhitelistedHost: postWl.hostname || undefined,
              },
            ),
          );
        }

        // Re-verify HTTPS transport after redirects for AES-128 keys (blocks HTTPS -> HTTP downgrade on whitelisted httpHosts)
        if (isKeyRequest) {
          let parsedFinalKey: URL;
          try {
            parsedFinalKey = new URL(finalUrl);
          } catch {
            abortAndFailFast(
              new ExtensionDownloadError("HLS 密钥重定向地址无效", {
                code: "HLS_KEY_INVALID",
              }),
            );
          }
          if (!isAllowedKeyTransportOrigin(parsedFinalKey!, allowedOrigins)) {
            abortAndFailFast(
              new ExtensionDownloadError(
                "HLS AES-128 密钥重定向后必须保持 HTTPS 安全传输",
                { code: "HLS_INSECURE_KEY_URI" },
              ),
            );
          }
        }

        if (resp.status === 403 || resp.status === 410) {
          abortAndFailFast(
            new ExtensionDownloadError(
              `媒体源签名链接已过期（HTTP ${resp.status}）`,
              { code: "MEDIA_URL_EXPIRED", httpStatus: resp.status },
            ),
          );
        }

        if (resp.status !== 200 && resp.status !== 206) {
          activeReqController.abort();
          releaseRequestLinks();
          void resp.body?.cancel?.().catch(() => {});
          throw new ExtensionDownloadError(`HLS 分片请求返回 HTTP ${resp.status}`, {
            httpStatus: resp.status,
          });
        }

        let validated206: ValidatedContentRange | null = null;
        if (sentRange && resp.status === 206) {
          try {
            validated206 = validate206ContentRangeAlignment(
              sentRange,
              resp.headers.get("content-range"),
            );
          } catch (err) {
            if (err instanceof ExtensionDownloadError) {
              abortAndFailFast(err);
            }
            activeReqController.abort(err);
            releaseRequestLinks();
            void resp.body?.cancel?.().catch(() => {});
            throw err;
          }
        } else if (sentRange && sentRange.end !== undefined && resp.status === 200) {
          // Open-ended Range (bytes=X-) receiving 200 OK is safely handled by Mediabunny's
          // sequential fallback; an explicit bounded Range (bytes=X-Y) receiving 200 OK
          // would misalign byte offsets and must fail closed.
          abortAndFailFast(
            new ExtensionDownloadError(
              "分片服务器忽略了有界 Range 请求并返回了 HTTP 200",
              { code: "HLS_RANGE_MISMATCH" },
            ),
          );
        }

        // Strict AES-128 key verification (HTTPS + exact 16 bytes + zero key logging)
        if (isKeyRequest) {
          if (resp.status !== 200) {
            abortAndFailFast(
              new ExtensionDownloadError(`HLS 密钥返回异常状态 HTTP ${resp.status}`, {
                code: "HLS_KEY_INVALID",
                httpStatus: resp.status,
              }),
            );
          }
          let keyBytes: Uint8Array<ArrayBuffer>;
          try {
            keyBytes = await readStreamWithByteCap(
              resp,
              activeReqController.signal,
              stallTimeoutMs,
              MAX_HLS_AES128_KEY_BYTES,
              "HLS AES-128 密钥体积超过 16 字节上限",
            );
          } finally {
            releaseRequestLinks();
          }
          if (keyBytes.byteLength !== MAX_HLS_AES128_KEY_BYTES) {
            failFast(
              new ExtensionDownloadError("HLS AES-128 密钥长度无效（必须为 16 字节）", {
                code: "HLS_KEY_INVALID",
              }),
            );
          }
          totalBytesFetched += keyBytes.byteLength;
          if (totalBytesFetched > maxTotalBytes) {
            failFast(
              new ExtensionDownloadError("HLS 下载总大小超过 8 GiB 安全上限", {
                code: "HLS_SIZE_LIMIT",
              }),
            );
          }
          const keyResp = new Response(keyBytes, {
            status: 200,
            statusText: "OK",
            headers: resp.headers,
          });
          Object.defineProperty(keyResp, "url", { value: finalUrl });
          return keyResp;
        }

        const contentType = resp.headers.get("content-type") || "";
        const treatAsPlaylist =
          playlistUrl ||
          isLikelyPlaylistUrl(finalUrl) ||
          isLikelyPlaylistContentType(contentType);

        if (treatAsPlaylist) {
          let playlistBytes: Uint8Array<ArrayBuffer>;
          try {
            playlistBytes = await readStreamWithByteCap(
              resp,
              activeReqController.signal,
              stallTimeoutMs,
              MAX_HLS_MANIFEST_BYTES,
              "HLS 清单体积超过 2 MiB 安全上限",
            );
          } finally {
            releaseRequestLinks();
          }
          totalBytesFetched += playlistBytes.byteLength;
          if (totalBytesFetched > maxTotalBytes) {
            failFast(
              new ExtensionDownloadError("HLS 下载总大小超过 8 GiB 安全上限", {
                code: "HLS_SIZE_LIMIT",
              }),
            );
          }
          const text = new TextDecoder("utf-8").decode(playlistBytes);
          let inspection: HlsPlaylistInspection;
          try {
            inspection = inspectHlsPlaylistText(text, finalUrl, {
              allowedOrigins,
              maxDurationSeconds,
            });
          } catch (err) {
            if (err instanceof ExtensionDownloadError) failFast(err);
            throw err;
          }
          if (inspection.hasDrmSessionKey) {
            sawDrmSessionKey = true;
          }
          for (const kUrl of inspection.keyUrls) {
            knownKeyUrls.add(kUrl);
          }
          if (!inspection.isMaster) {
            prefetcher.registerMediaPlaylist(finalUrl, text);
          }
          const cloned = new Response(playlistBytes, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
          Object.defineProperty(cloned, "url", { value: finalUrl });
          return cloned;
        }

        // Media segment: stream-count bytes against task-level cap, enforce per-chunk
        // stall timeout, and verify body completeness on natural server EOF.
        if (resp.body) {
          const reader = resp.body.getReader();
          const hasContentEncoding = Boolean(resp.headers.get("content-encoding")?.trim());
          let expectedResponseBytes: number | null = null;
          if (!hasContentEncoding) {
            if (validated206 !== null) {
              expectedResponseBytes = validated206.expectedBytes;
            } else if (resp.status === 200) {
              const rawCl = resp.headers.get("content-length")?.trim();
              if (rawCl && /^\d+$/.test(rawCl)) {
                const parsedCl = Number(rawCl);
                if (Number.isSafeInteger(parsedCl) && parsedCl >= 0) {
                  expectedResponseBytes = parsedCl;
                }
              }
            }
          }
          let streamedResponseBytes = 0;
          let consumerCancelled = false;
          let linksReleased = false;
          const releaseOnce = () => {
            if (!linksReleased) {
              linksReleased = true;
              releaseRequestLinks();
            }
          };
          const reqCtrl = activeReqController;
          const respStatus = resp.status;

          const countedStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              let timer: ReturnType<typeof setTimeout> | null = null;
              let timeoutErr: ExtensionDownloadError | null = null;
              try {
                throwIfAborted(internalAbort.signal);
                throwIfAborted(reqCtrl.signal);
                const readPromise = reader.read();
                const timeoutPromise = new Promise<never>((_res, rej) => {
                  timer = setTimeout(() => {
                    timeoutErr = new ExtensionDownloadError(
                      "HLS 媒体分片读取超时，请重试",
                      { code: "HLS_TIMEOUT" },
                    );
                    fatalError = fatalError ?? timeoutErr;
                    if (!internalAbort.signal.aborted) {
                      internalAbort.abort(timeoutErr);
                    }
                    void readPromise.catch(() => {});
                    rej(timeoutErr);
                    reqCtrl.abort(timeoutErr);
                    void reader.cancel(timeoutErr).catch(() => {});
                  }, stallTimeoutMs);
                });
                let readRes: ReadableStreamReadResult<Uint8Array>;
                try {
                  readRes = await Promise.race([readPromise, timeoutPromise]);
                } finally {
                  if (timer !== null) clearTimeout(timer);
                }
                if (timeoutErr) {
                  throw timeoutErr;
                }
                const { done, value } = readRes;
                if (done) {
                  releaseOnce();
                  if (
                    !consumerCancelled &&
                    !reqCtrl.signal.aborted &&
                    expectedResponseBytes !== null &&
                    streamedResponseBytes < expectedResponseBytes
                  ) {
                    const truncErr = new ExtensionDownloadError(
                      `HLS 媒体分片响应体不完整（预期 ${expectedResponseBytes} 字节，实收 ${streamedResponseBytes} 字节）`,
                      {
                        code:
                          respStatus === 206
                            ? "HLS_RANGE_MISMATCH"
                            : "HLS_TRUNCATED_RESPONSE",
                      },
                    );
                    fatalError = fatalError ?? truncErr;
                    if (!internalAbort.signal.aborted) {
                      internalAbort.abort(truncErr);
                    }
                    controller.error(truncErr);
                    return;
                  }
                  controller.close();
                  return;
                }
                if (value && value.byteLength > 0) {
                  streamedResponseBytes += value.byteLength;
                  if (
                    expectedResponseBytes !== null &&
                    streamedResponseBytes > expectedResponseBytes
                  ) {
                    releaseOnce();
                    const overErr = new ExtensionDownloadError(
                      "HLS 媒体分片响应体超出声明长度",
                      { code: "HLS_RANGE_MISMATCH" },
                    );
                    reqCtrl.abort(overErr);
                    void reader.cancel(overErr).catch(() => {});
                    fatalError = fatalError ?? overErr;
                    if (!internalAbort.signal.aborted) {
                      internalAbort.abort(overErr);
                    }
                    controller.error(overErr);
                    return;
                  }
                  totalBytesFetched += value.byteLength;
                  if (totalBytesFetched > maxTotalBytes) {
                    releaseOnce();
                    const limErr = new ExtensionDownloadError(
                      "HLS 下载总大小超过 8 GiB 安全上限",
                      { code: "HLS_SIZE_LIMIT" },
                    );
                    reqCtrl.abort(limErr);
                    void reader.cancel(limErr).catch(() => {});
                    fatalError = fatalError ?? limErr;
                    if (!internalAbort.signal.aborted) {
                      internalAbort.abort(limErr);
                    }
                    controller.error(limErr);
                    return;
                  }
                  controller.enqueue(value);
                }
              } catch (err) {
                releaseOnce();
                void reader.cancel().catch(() => {});
                if (timeoutErr && err instanceof ExtensionDownloadError) {
                  fatalError = fatalError ?? err;
                  if (!internalAbort.signal.aborted) {
                    internalAbort.abort(err);
                  }
                }
                controller.error(err);
              }
            },
            cancel(reason) {
              consumerCancelled = true;
              reqCtrl.abort(reason);
              releaseOnce();
              return reader.cancel(reason);
            },
          });
          const countedResp = new Response(countedStream, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
          Object.defineProperty(countedResp, "url", { value: finalUrl });
          return countedResp;
        }

        releaseRequestLinks();
        return resp;
      };

      let input: ReturnType<typeof Object> & {
        getVideoTracks(): Promise<HlsTrackLike[]>;
        getAudioTracks(): Promise<HlsTrackLike[]>;
        dispose(): void;
      } | null = null;
      let outputSink: OpfsSinkLike | null = null;
      let wrappedWritable: WrappedSinkWritable | null = null;
      let conversion: {
        isValid: boolean;
        discardedTracks: Array<{ track: HlsTrackLike; reason: string }>;
        utilizedTracks: HlsTrackLike[];
        onProgress?: (progress: number) => void;
        execute(): Promise<void>;
        cancel(): Promise<void>;
      } | null = null;
      let outputFinalized = false;

      const onCancelConversion = () => {
        try {
          void conversion?.cancel?.().catch(() => {});
        } catch {
          // Ignore
        }
        try {
          input?.dispose?.();
        } catch {
          // Ignore
        }
      };

      try {
        reportProgress(
          {
            status: "downloading",
            statusText: HLS_STATUS_PARSING,
            loaded: 0,
            total: 0,
            totalIsExact: false,
            percent: 0,
          },
          true,
        );

        const source = new mb.UrlSource(masterUrl, {
          fetchFn: guardedFetch,
          parallelism: 2,
          maxCacheSize: 16 * 1024 * 1024,
          getRetryDelay: () => null,
          handleUnhandledError: (err: unknown) => {
            if (!fatalError && err instanceof ExtensionDownloadError) {
              fatalError = err;
            }
            if (!internalAbort.signal.aborted) {
              internalAbort.abort(err);
            }
          },
        });
        input = new mb.Input({
          source,
          formats: mb.HLS_FORMATS,
        });

        const [videoTracks, audioTracks] = await Promise.all([
          input.getVideoTracks(),
          input.getAudioTracks(),
        ]);
        if (fatalError) throw fatalError;
        throwIfAborted(signal);

        const mp4Format = new mb.Mp4OutputFormat({ fastStart: false });
        const supportedVideoCodecs = new Set(
          (mp4Format.getSupportedVideoCodecs?.() ?? ["avc", "hevc", "vp9", "av1"]).map((c) =>
            c.toLowerCase(),
          ),
        );
        const supportedAudioCodecs = new Set(
          (mp4Format.getSupportedAudioCodecs?.() ?? ["aac", "mp3", "opus", "flac", "ac3", "eac3"]).map(
            (c) => c.toLowerCase(),
          ),
        );

        const selected = await selectAdaptiveHlsTracks({
          videoTracks,
          audioTracks,
          supportedVideoCodecs,
          supportedAudioCodecs,
          hlsOptions: spec.hlsOptions,
        });
        if (fatalError) throw fatalError;
        throwIfAborted(signal);

        const outMime = selected.isAudioOnly ? "audio/mp4" : "video/mp4";
        outputSink = await openOpfsSink(taskId, outMime, "hls-out");
        wrappedWritable = createSinkWritableForStreamTarget(outputSink);
        const target = new mb.StreamTarget(wrappedWritable.stream, {
          chunked: true,
          chunkSize: 8 * 1024 * 1024,
        });
        const output = new mb.Output({ format: mp4Format, target });

        const selectedVideoId = selected.videoTrack?.id;
        const selectedAudioId = selected.audioTrack?.id;

        conversion = await mb.Conversion.init({
          input,
          output,
          tracks: "all",
          copy: { mode: "forced", shiftTolerance: 0 },
          showWarnings: false,
          video: (track) =>
            selectedVideoId !== undefined && track.id === selectedVideoId
              ? {}
              : { discard: true },
          audio: (track) =>
            selectedAudioId !== undefined && track.id === selectedAudioId
              ? {}
              : { discard: true },
        });
        if (fatalError) throw fatalError;

        const unintendedDiscards = (conversion.discardedTracks || []).filter(
          (d) => d.reason !== "discarded_by_user",
        );
        if (!conversion.isValid || unintendedDiscards.length > 0) {
          const reasons = unintendedDiscards
            .map((d) => `${d.track?.type || "track"}:${d.reason}`)
            .join(", ");
          throw new ExtensionDownloadError(
            `该 HLS 轨道无法无损封装为 MP4${reasons ? `（${reasons}）` : ""}`,
            { code: "HLS_LOSSLESS_COPY_UNSUPPORTED" },
          );
        }

        const utilizedIds = new Set(
          (conversion.utilizedTracks || []).map((t) => `${t.type || ""}:${String(t.id)}`),
        );
        const hasUtilizedVideo =
          selectedVideoId === undefined ||
          utilizedIds.has(`video:${String(selectedVideoId)}`) ||
          (conversion.utilizedTracks || []).some((t) => t.id === selectedVideoId);
        const hasUtilizedAudio =
          selectedAudioId === undefined ||
          utilizedIds.has(`audio:${String(selectedAudioId)}`) ||
          (conversion.utilizedTracks || []).some((t) => t.id === selectedAudioId);
        if (!hasUtilizedVideo || !hasUtilizedAudio) {
          throw new ExtensionDownloadError(
            "HLS 无损合流缺少预期的视频或音频轨道，已中止保存",
            { code: "HLS_LOSSLESS_COPY_UNSUPPORTED" },
          );
        }

        let lastPercent = 1;
        conversion.onProgress = (progress: number) => {
          const pct = Math.max(
            lastPercent,
            Math.min(97, Math.round(Math.max(0, Math.min(1, progress)) * 97)),
          );
          lastPercent = pct;
          reportProgress({
            status: pct >= 95 ? "muxing" : "downloading",
            statusText: HLS_STATUS_REMUXING,
            loaded: totalBytesFetched,
            total: 0,
            totalIsExact: false,
            percent: pct,
          });
        };

        signal.addEventListener("abort", onCancelConversion, { once: true });
        prefetcher.activate();
        await conversion.execute();
        if (fatalError) throw fatalError;
        throwIfAborted(signal);

        outputFinalized = true;
        if (wrappedWritable.usesRawWritable) {
          outputSink.markWritableClosed?.();
        }

        reportProgress(
          {
            status: "muxing",
            statusText: HLS_STATUS_REMUXING,
            loaded: totalBytesFetched,
            total: totalBytesFetched,
            totalIsExact: true,
            percent: 98,
            speed: 0,
          },
          true,
        );

        await handoffSinkAndWaitRelease({
          taskId,
          spec: { ...spec, mimeType: outMime },
          sink: outputSink,
          signal,
          reportProgress,
        });
        return;
      } catch (err) {
        let effectiveErr: unknown = fatalError ?? err;
        if (
          sawDrmSessionKey &&
          !fatalError &&
          !isAbortLikeError(effectiveErr, signal) &&
          (!(effectiveErr instanceof ExtensionDownloadError) ||
            effectiveErr.code === "HLS_NO_COPYABLE_TRACKS" ||
            effectiveErr.code === "HLS_LOSSLESS_COPY_UNSUPPORTED")
        ) {
          effectiveErr = new ExtensionDownloadError(
            "该 HLS 视频受 DRM 加密保护（EXT-X-SESSION-KEY），暂不支持下载",
            { code: "DRM_NOT_SUPPORTED" },
          );
        }
        if (!outputFinalized) {
          try {
            await conversion?.cancel?.();
          } catch {
            // Ignore cancel errors during teardown
          }
          if (wrappedWritable) {
            await wrappedWritable.forceAbort(effectiveErr);
          }
        }
        if (outputSink) {
          await outputSink.cleanup(effectiveErr);
        }
        if (isAbortLikeError(effectiveErr, signal)) {
          throw effectiveErr;
        }
        if (
          isNonRetriableFatalHlsError(effectiveErr) ||
          (effectiveErr instanceof ExtensionDownloadError &&
            effectiveErr.code === "UNWHITELISTED_CDN" &&
            manifestRoutes.length === 1)
        ) {
          throw effectiveErr;
        }
        lastErr = effectiveErr;
      } finally {
        onPrefetcherStats?.(prefetcher.getStats());
        prefetcher.dispose();
        signal.removeEventListener("abort", forwardAbort);
        signal.removeEventListener("abort", onCancelConversion);
        try {
          input?.dispose?.();
        } catch {
          // Ignore
        }
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new ExtensionDownloadError("自适应 HLS 无损封装失败");
  } finally {
    onExitTask?.();
  }
}

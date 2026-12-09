/**
 * Shared pure batch share-link extractor, hard-wrap healer, canonical deduplicator,
 * and preflight validator for DokiTool Web `/batch/` (and ready for Batch 4 extension reuse).
 *
 * Notice: In Batch 3 (Phase 1), this module is intentionally consumed ONLY by Web `/batch/`
 * so the shipped Chrome MV3 extension bundle remains byte-for-byte identical (`diff: 0`).
 * Domain registration is derived read-only from `PLATFORM_DOMAIN_SPECS` (preserving the
 * frozen gateway exclusion for `xhs.com`).
 */
import {
  matchWebPlatformDomainHost,
  type WebPlatformId,
} from "../utils/webPlatformDomains";
import {
  DEFAULT_MAX_SCAN_CHARS,
  DEFAULT_MAX_SCAN_LINES,
  EXPLICIT_URL_RE,
  MAX_HEALED_LINE_LENGTH,
  SCHEMELESS_PLATFORM_URL_RE,
  healHardWrappedShareText,
  stripTrailingPunctuation,
} from "../utils/urlExtractor";

export const BATCH_MAX_URLS = 8 as const;
export const BATCH_MAX_SCAN_CHARS = DEFAULT_MAX_SCAN_CHARS;
export const BATCH_MAX_SCAN_LINES = DEFAULT_MAX_SCAN_LINES;
export const BATCH_MAX_OVERFLOW_STORE = 64 as const;
export const BATCH_MAX_TRACKED_KEYS = 256 as const;

export type BatchUrlWarningCode =
  | "likely_feed_or_profile"
  | "xhs_missing_xsec_token";

export interface BatchExtractedItem {
  url: string;
  platform: WebPlatformId | "generic";
  platformLabel: string;
  dedupeKey: string;
  youtubeVideoId?: string;
  isGeneric: boolean;
  warnings: BatchUrlWarningCode[];
}

export interface BatchExtractResult {
  items: BatchExtractedItem[];
  overflowItems: BatchExtractedItem[];
  overflowCount: number;
  duplicateCount: number;
  ignoredLineCount: number;
  healedWrapCount: number;
  totalUniqueCount: number;
  maxUrls: number;
  inputTruncated: boolean;
}

const HOSTNAME_SYNTAX = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const YOUTUBE_VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const MAX_ACTIVE_GENERIC_URL_LENGTH = 2048;

const TRACKING_QUERY_PARAMS: ReadonlySet<string> = new Set([
  "spm",
  "spm_id_from",
  "vd_source",
  "from_spmid",
  "from",
  "seid",
  "share_source",
  "share_medium",
  "share_plat",
  "share_from",
  "share_session_id",
  "share_tag",
  "share_copy_link",
  "uniquekey",
  "timestamp",
  "fbclid",
  "gclid",
  "igshid",
  "igsh",
  "si",
  "pp",
  "feature",
  "s",
  "t",
  "ref_src",
  "ref_url",
  "app",
  "is_from_webapp",
  "sender_device",
  "web_id",
  "ug_source",
  "ug_btm",
  "enter_from",
  "xsec_source",
]);

function isTrackingParam(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.startsWith("utm_") || TRACKING_QUERY_PARAMS.has(lower);
}

function isIpLiteralOrInvalidHost(host: string): boolean {
  if (!host || host.length > 253) return true;
  if (host.startsWith("[") || host.includes(":") || host.includes("..")) {
    return true;
  }
  if (!HOSTNAME_SYNTAX.test(host)) {
    return true;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || /^(?:0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }
  return false;
}

function isBlockedHost(host: string): boolean {
  if (!host.includes(".")) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host === "home.arpa" ||
    host.endsWith(".home.arpa") ||
    host.endsWith(".invalid") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".intranet") ||
    host.endsWith(".private") ||
    host === "dokitool.com" ||
    host.endsWith(".dokitool.com")
  ) {
    return true;
  }
  return false;
}

/**
 * Heals hard-wrapped URLs broken across consecutive lines by notes/chat apps,
 * such as Xiaohongshu share links split right after `?` / `&` / `=` / `/`
 * (`https://www.xiaohongshu.com/discovery/item/<id>?\nsource=webshare&xsec_token=...=`).
 *
 * Delegates directly to `healHardWrappedShareText` in `utils/urlExtractor.ts`
 * so single-link and batch-link hard-wrap healing share one hardened SSOT.
 */
export function healHardWrappedText(rawText: string): {
  lines: string[];
  healedWrapCount: number;
  inputTruncated: boolean;
} {
  return healHardWrappedShareText(rawText, {
    maxScanChars: BATCH_MAX_SCAN_CHARS,
    maxScanLines: BATCH_MAX_SCAN_LINES,
    maxHealedLineLength: MAX_HEALED_LINE_LENGTH,
  });
}

function validateAndParseHttpUrl(raw: string): { parsed: URL; cleanUrl: string } | null {
  if (typeof raw !== "string") return null;
  const hashIdx = raw.indexOf("#");
  const withoutHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const trimmed = stripTrailingPunctuation(withoutHash).trim();
  if (!trimmed || trimmed.length > 4096) return null;

  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f || code === 0x5c) {
      return null;
    }
  }

  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx <= 0) return null;
  const rawScheme = trimmed.slice(0, schemeIdx).toLowerCase();
  if (rawScheme !== "http" && rawScheme !== "https") return null;

  const afterScheme = trimmed.slice(schemeIdx + 3);
  const pathStart = afterScheme.search(/[/?#]/);
  const authority = pathStart >= 0 ? afterScheme.slice(0, pathStart) : afterScheme;
  if (!authority || authority.includes("@") || authority.endsWith(":")) {
    return null;
  }

  const colonIdx = authority.lastIndexOf(":");
  if (colonIdx >= 0) {
    const portStr = authority.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (
      (rawScheme === "https" && portNum !== 443) ||
      (rawScheme === "http" && portNum !== 80)
    ) {
      return null;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password || parsed.port !== "") {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (isIpLiteralOrInvalidHost(host) || isBlockedHost(host)) {
    return null;
  }

  parsed.hash = "";
  // Preserve original signed query bytes (e.g. xsec_token=...=) while removing fragments/trailing punctuation
  return { parsed, cleanUrl: trimmed };
}

function splitPathSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractYouTubeId(url: URL): string | undefined {
  const host = url.hostname.toLowerCase();
  const segments = splitPathSegments(url.pathname);
  let candidate = "";

  if (host === "youtu.be" || host === "www.youtu.be") {
    if (segments.length >= 1) candidate = segments[0];
  } else if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    if (segments.length === 1 && segments[0].toLowerCase() === "watch") {
      candidate = url.searchParams.get("v") ?? "";
    } else if (
      segments.length >= 2 &&
      ["shorts", "embed", "live", "v"].includes(segments[0].toLowerCase())
    ) {
      candidate = segments[1];
    }
  }
  return YOUTUBE_VIDEO_ID_RE.test(candidate) ? candidate : undefined;
}

function fallbackDedupeKey(platform: WebPlatformId | "generic", url: URL): string {
  const host = url.hostname.toLowerCase();
  const cleanPath =
    url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : "/";
  const keptParams: Array<[string, string]> = [];
  url.searchParams.forEach((value, key) => {
    if (!isTrackingParam(key) && key !== "xsec_token") {
      keptParams.push([key, value]);
    }
  });
  keptParams.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  const queryPart = keptParams.length
    ? `?${keptParams
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&")}`
    : "";
  return `${platform}:url:${host}${cleanPath}${queryPart}`;
}

function analyzePlatformUrl(
  platform: WebPlatformId,
  url: URL,
): {
  dedupeKey: string;
  youtubeVideoId?: string;
  warnings: BatchUrlWarningCode[];
} {
  const host = url.hostname.toLowerCase();
  const segments = splitPathSegments(url.pathname);
  const warnings: BatchUrlWarningCode[] = [];

  switch (platform) {
    case "youtube": {
      const youtubeVideoId = extractYouTubeId(url);
      if (youtubeVideoId) {
        return {
          dedupeKey: `youtube:video:${youtubeVideoId}`,
          youtubeVideoId,
          warnings,
        };
      }
      warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "douyin": {
      const modalId = url.searchParams.get("modal_id")?.trim() ?? "";
      if (/^\d{1,25}$/.test(modalId)) {
        return { dedupeKey: `douyin:item:${modalId}`, warnings };
      }
      const vid = url.searchParams.get("vid")?.trim() ?? "";
      if (/^\d{1,25}$/.test(vid)) {
        return { dedupeKey: `douyin:item:${vid}`, warnings };
      }
      if (
        segments.length >= 2 &&
        ["video", "note", "slides"].includes(segments[0].toLowerCase())
      ) {
        const directMatch = /^(\d{1,25})(?:\.html)?$/i.exec(segments[1]);
        if (directMatch) {
          return { dedupeKey: `douyin:item:${directMatch[1]}`, warnings };
        }
      }
      if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "share" &&
        ["video", "note", "slides"].includes(segments[1].toLowerCase())
      ) {
        const shareMatch = /^(\d{1,25})(?:\.html)?$/i.exec(segments[2]);
        if (shareMatch) {
          return { dedupeKey: `douyin:item:${shareMatch[1]}`, warnings };
        }
      }
      if (host === "v.douyin.com" && segments.length >= 1) {
        return { dedupeKey: `douyin:short:${segments[0]}`, warnings };
      }
      warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "xiaohongshu": {
      if (host === "xhslink.com" || host.endsWith(".xhslink.com")) {
        if (segments.length >= 1) {
          return {
            dedupeKey: `xiaohongshu:short:${segments.join("/")}`,
            warnings,
          };
        }
        warnings.push("likely_feed_or_profile");
        return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
      }
      let noteId = "";
      if (
        segments.length >= 2 &&
        segments[0].toLowerCase() === "explore" &&
        /^[0-9a-f]{24}$/i.test(segments[1])
      ) {
        noteId = segments[1].toLowerCase();
      } else if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "discovery" &&
        segments[1].toLowerCase() === "item" &&
        /^[0-9a-f]{24}$/i.test(segments[2])
      ) {
        noteId = segments[2].toLowerCase();
      } else if (
        segments.length >= 4 &&
        segments[0].toLowerCase() === "user" &&
        segments[1].toLowerCase() === "profile" &&
        /^[0-9a-f]{24}$/i.test(segments[3])
      ) {
        noteId = segments[3].toLowerCase();
      }
      if (noteId) {
        const token = url.searchParams.get("xsec_token")?.trim() ?? "";
        if (!token) {
          warnings.push("xhs_missing_xsec_token");
        }
        return { dedupeKey: `xiaohongshu:note:${noteId}`, warnings };
      }
      // Also flag non-standard 24+ hex / item paths lacking xsec_token
      if (
        (segments.length >= 3 &&
          segments[0].toLowerCase() === "discovery" &&
          segments[1].toLowerCase() === "item") ||
        (segments.length >= 2 && segments[0].toLowerCase() === "explore")
      ) {
        if (!(url.searchParams.get("xsec_token")?.trim())) {
          warnings.push("xhs_missing_xsec_token");
        }
        return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
      }
      warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "bilibili": {
      if (host === "b23.tv" || host.endsWith(".b23.tv")) {
        if (segments.length >= 1) {
          return { dedupeKey: `bilibili:short:${segments[0]}`, warnings };
        }
        warnings.push("likely_feed_or_profile");
        return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
      }
      if (
        segments.length >= 2 &&
        segments[0].toLowerCase() === "video" &&
        /^(?:BV[A-Za-z0-9]{10}|av\d+)$/i.test(segments[1])
      ) {
        const rawId = segments[1].toLowerCase().startsWith("bv")
          ? `BV${segments[1].slice(2)}`
          : segments[1].toLowerCase();
        const rawPage = url.searchParams.get("p")?.trim() ?? "";
        const page = /^[1-9]\d*$/.test(rawPage) ? rawPage : "1";
        return { dedupeKey: `bilibili:video:${rawId}:p=${page}`, warnings };
      }
      const bvidParam = url.searchParams.get("bvid")?.trim() ?? "";
      if (/^BV[A-Za-z0-9]{10}$/i.test(bvidParam)) {
        const rawId = `BV${bvidParam.slice(2)}`;
        const rawPage = url.searchParams.get("p")?.trim() ?? "";
        const page = /^[1-9]\d*$/.test(rawPage) ? rawPage : "1";
        return { dedupeKey: `bilibili:video:${rawId}:p=${page}`, warnings };
      }
      if (segments.length === 0) warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "x": {
      if (host === "t.co") {
        return { dedupeKey: `x:short:${segments[0] ?? ""}`, warnings };
      }
      const statusIdx = segments.findIndex((s) => s.toLowerCase() === "status");
      if (
        statusIdx >= 0 &&
        statusIdx + 1 < segments.length &&
        /^\d{5,25}$/.test(segments[statusIdx + 1])
      ) {
        return { dedupeKey: `x:status:${segments[statusIdx + 1]}`, warnings };
      }
      if (segments.length <= 1) warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "tiktok": {
      if (
        (host === "vm.tiktok.com" || host === "vt.tiktok.com") &&
        segments.length >= 1
      ) {
        return { dedupeKey: `tiktok:short:${segments[0]}`, warnings };
      }
      const typeIdx = segments.findIndex((s) =>
        ["video", "photo"].includes(s.toLowerCase()),
      );
      if (
        typeIdx >= 0 &&
        typeIdx + 1 < segments.length &&
        /^\d{5,25}$/.test(segments[typeIdx + 1])
      ) {
        return { dedupeKey: `tiktok:item:${segments[typeIdx + 1]}`, warnings };
      }
      if (segments.length <= 1) warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "instagram": {
      if (
        segments.length >= 2 &&
        ["p", "reel", "reels", "tv"].includes(segments[0].toLowerCase())
      ) {
        return { dedupeKey: `instagram:post:${segments[1]}`, warnings };
      }
      if (segments.length <= 1) warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "pinterest": {
      if (host === "pin.it" && segments.length >= 1) {
        return { dedupeKey: `pinterest:short:${segments[0]}`, warnings };
      }
      if (
        segments.length >= 2 &&
        segments[0].toLowerCase() === "pin" &&
        /^\d{5,25}$/.test(segments[1])
      ) {
        return { dedupeKey: `pinterest:pin:${segments[1]}`, warnings };
      }
      if (segments.length === 0) warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "jimeng": {
      const isValidJimengId = (candidate: string): boolean => {
        if (!/^[1-9]\d{14,18}$/.test(candidate)) return false;
        try {
          const parsedId = BigInt(candidate);
          return parsedId > 0n && parsedId <= 9223372036854775807n;
        } catch {
          return false;
        }
      };
      if (
        segments.length === 2 &&
        segments[0].toLowerCase() === "s" &&
        /^[A-Za-z0-9_-]{4,64}$/.test(segments[1])
      ) {
        return { dedupeKey: `jimeng:short:${host}:${segments[1]}`, warnings };
      }
      if (
        segments.length >= 3 &&
        segments[0].toLowerCase() === "ai-tool" &&
        segments[1].toLowerCase() === "work-detail" &&
        isValidJimengId(segments[2])
      ) {
        return { dedupeKey: `jimeng:item:${host}:${segments[2]}`, warnings };
      }
      const pathname = url.pathname;
      if (
        pathname.startsWith("/activities/") ||
        pathname.startsWith("/ai-tool/") ||
        pathname.startsWith("/share")
      ) {
        for (const key of ["id", "item_id", "work_id", "published_item_id"]) {
          const candidate = url.searchParams.get(key)?.trim() || "";
          if (isValidJimengId(candidate)) {
            return { dedupeKey: `jimeng:item:${host}:${candidate}`, warnings };
          }
        }
      }
      warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    case "doubao": {
      if (
        segments.length === 2 &&
        segments[0].toLowerCase() === "thread" &&
        /^[A-Za-z0-9_-]{8,64}$/.test(segments[1])
      ) {
        return { dedupeKey: `doubao:thread:${segments[1]}`, warnings };
      }
      warnings.push("likely_feed_or_profile");
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }

    default: {
      if (segments.length === 0 && !url.search) {
        warnings.push("likely_feed_or_profile");
      }
      return { dedupeKey: fallbackDedupeKey(platform, url), warnings };
    }
  }
}

export function matchBatchCandidateUrl(
  rawUrl: string,
): BatchExtractedItem | null {
  const checked = validateAndParseHttpUrl(rawUrl);
  if (!checked) return null;
  const { parsed, cleanUrl } = checked;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");

  const spec = matchWebPlatformDomainHost(host);
  if (spec) {
    const analyzed = analyzePlatformUrl(spec.id, parsed);
    return {
      url: cleanUrl,
      platform: spec.id,
      platformLabel: spec.label,
      dedupeKey: analyzed.dedupeKey,
      ...(analyzed.youtubeVideoId
        ? { youtubeVideoId: analyzed.youtubeVideoId }
        : {}),
      isGeneric: false,
      warnings: analyzed.warnings,
    };
  }

  // Tier-2 generic public URL: require length <= 2048 and non-empty path or query
  if (cleanUrl.length > MAX_ACTIVE_GENERIC_URL_LENGTH) return null;
  if (parsed.pathname.replace(/\/+/g, "") === "" && parsed.search === "") {
    return null;
  }

  const label = host.startsWith("www.") && host.length > 4 ? host.slice(4) : host;
  return {
    url: cleanUrl,
    platform: "generic",
    platformLabel: label,
    dedupeKey: fallbackDedupeKey("generic", parsed),
    isGeneric: true,
    warnings: [],
  };
}

function extractCandidatesFromLine(line: string): string[] {
  const found: Array<{ index: number; value: string }> = [];
  const explicitRanges: Array<[number, number]> = [];

  for (const match of line.matchAll(EXPLICIT_URL_RE)) {
    if (!match[0]) continue;
    const start = match.index ?? 0;
    const end = start + match[0].length;
    explicitRanges.push([start, end]);
    found.push({ index: start, value: match[0] });
  }

  let rangeIdx = 0;
  for (const match of line.matchAll(SCHEMELESS_PLATFORM_URL_RE)) {
    const bare = match[1];
    if (!bare) continue;
    const matchStart = match.index ?? 0;
    const bareStart = matchStart + (match[0].length - bare.length);
    const bareEnd = bareStart + bare.length;
    while (
      rangeIdx < explicitRanges.length &&
      explicitRanges[rangeIdx][1] <= bareStart
    ) {
      rangeIdx++;
    }
    const overlapsExplicit =
      rangeIdx < explicitRanges.length &&
      bareStart >= explicitRanges[rangeIdx][0] &&
      bareEnd <= explicitRanges[rangeIdx][1];
    if (overlapsExplicit) continue;
    const prefix = line.slice(Math.max(0, bareStart - 8), bareStart);
    if (/:\/\/$/i.test(prefix)) continue;
    found.push({ index: bareStart, value: `https://${bare}` });
  }

  found.sort((a, b) => a.index - b.index);
  return found.map((entry) => entry.value);
}

/**
 * Decides whether a later duplicate candidate carries strictly richer access
 * context than an earlier candidate with the same canonical `dedupeKey`.
 *
 * Currently scoped strictly to Xiaohongshu `xsec_token` presence:
 * - Earlier missing `xsec_token` + later carrying non-empty `xsec_token` -> upgrade in place.
 * - Earlier already carrying `xsec_token` (or both carrying different tokens) -> keep first-seen
 *   deterministically without guessing token freshness or modifying signed query parameters.
 */
function shouldPreferDuplicateCandidate(
  existing: BatchExtractedItem,
  candidate: BatchExtractedItem,
): boolean {
  if (
    existing.platform === "xiaohongshu" &&
    candidate.platform === "xiaohongshu"
  ) {
    const existingMissingToken = existing.warnings.includes(
      "xhs_missing_xsec_token",
    );
    const candidateMissingToken = candidate.warnings.includes(
      "xhs_missing_xsec_token",
    );
    return existingMissingToken && !candidateMissingToken;
  }
  return false;
}

/**
 * Extracts, heals hard wraps, validates, and deduplicates share links from
 * multi-line pasted text, enforcing the hard batch cap (`maxUrls = 8`) while
 * keeping scan time and memory strictly bounded on huge pasted inputs.
 */
export function extractBatchUrls(
  rawText: string,
  maxUrls: number = BATCH_MAX_URLS,
): BatchExtractResult {
  const safeMax = Math.max(1, Math.min(BATCH_MAX_URLS, Math.floor(maxUrls)));
  const { lines, healedWrapCount, inputTruncated } = healHardWrappedText(rawText);
  if (lines.length === 0) {
    return {
      items: [],
      overflowItems: [],
      overflowCount: 0,
      duplicateCount: 0,
      ignoredLineCount: 0,
      healedWrapCount: 0,
      totalUniqueCount: 0,
      maxUrls: safeMax,
      inputTruncated,
    };
  }

  const items: BatchExtractedItem[] = [];
  const overflowItems: BatchExtractedItem[] = [];
  const seenIndexByKey = new Map<string, number>();
  let totalUniqueCount = 0;
  let overflowCount = 0;
  let duplicateCount = 0;
  let ignoredLineCount = 0;

  for (const line of lines) {
    const rawCandidates = extractCandidatesFromLine(line);
    if (rawCandidates.length === 0) {
      ignoredLineCount++;
      continue;
    }

    let matchedAnyInLine = false;
    for (const candidate of rawCandidates) {
      const matched = matchBatchCandidateUrl(candidate);
      if (!matched) continue;
      matchedAnyInLine = true;
      const existingIdx = seenIndexByKey.get(matched.dedupeKey);
      if (existingIdx !== undefined) {
        duplicateCount++;
        if (existingIdx < items.length) {
          if (shouldPreferDuplicateCandidate(items[existingIdx], matched)) {
            items[existingIdx] = matched;
          }
        } else {
          const overflowIdx = existingIdx - items.length;
          if (
            overflowIdx < overflowItems.length &&
            shouldPreferDuplicateCandidate(overflowItems[overflowIdx], matched)
          ) {
            overflowItems[overflowIdx] = matched;
          }
        }
      } else {
        const assignedIdx = totalUniqueCount;
        totalUniqueCount++;
        if (items.length < safeMax) {
          items.push(matched);
          seenIndexByKey.set(matched.dedupeKey, assignedIdx);
        } else {
          overflowCount++;
          if (overflowItems.length < BATCH_MAX_OVERFLOW_STORE) {
            overflowItems.push(matched);
          }
          if (seenIndexByKey.size < BATCH_MAX_TRACKED_KEYS) {
            seenIndexByKey.set(matched.dedupeKey, assignedIdx);
          }
        }
      }
    }

    if (!matchedAnyInLine) {
      ignoredLineCount++;
    }
  }

  return {
    items,
    overflowItems,
    overflowCount,
    duplicateCount,
    ignoredLineCount,
    healedWrapCount,
    totalUniqueCount,
    maxUrls: safeMax,
    inputTruncated,
  };
}

/**
 * Pure share-text URL extractor for messy mobile & desktop clipboard payloads
 * shared identically by Web SPA (`utils/urlExtractor.ts`, `core/batchUrlExtractor.ts`)
 * and Chrome MV3 Extension (`extension/urlMatcher.ts`, `extension/bg/tabSyncPrivacyFirewall.ts`).
 *
 * Domain matching is derived from `PLATFORM_DOMAIN_SPECS` SSOT (18 core platforms,
 * preserving the frozen gateway exclusion for `xhs.com` and dropping unregistered domains).
 *
 * Handles:
 * - Zero-width / invisible format characters (`\u200B`, `\uFEFF`, `\u2060`, etc.)
 * - Hard-wrapped multi-line share URLs (e.g., Xiaohongshu `...\n?source=webshare&xsec_token=...`)
 * - Adjacent Emoji / pictographs / CJK / Hiragana / Katakana / Hangul
 * - Trailing ASCII & CJK punctuation (`.,;!?:`'"\`) while preserving balanced brackets
 * - Scheme-less known platform short links derived from `PLATFORM_DOMAIN_SPECS`
 * - Multi-URL chat snippets: prefers the first recognized supported-platform URL
 *   over unrelated links (e.g., ads or profiles before the media share link).
 */
import {
  PLATFORM_DOMAIN_SPECS,
  matchPlatformDomainHost,
} from "./platformDomains";

export const ZERO_WIDTH_RE = /[\u200B-\u200D\u200E\u200F\u2060\uFEFF]/g;
export const MAX_HEALED_LINE_LENGTH = 4096 as const;
export const DEFAULT_MAX_SCAN_CHARS = 120_000 as const;
export const DEFAULT_MAX_SCAN_LINES = 1_500 as const;

export const NON_URL_BOUNDARY_CHARS =
  `\\s<>"'\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Extended_Pictographic}\\u2014\\u2018-\\u201D\\u2026\\u203B\\u2600-\\u27BF\\u3000-\\u303F\\uFE00-\\uFE0F\\uFE10-\\uFE1F\\uFE30-\\uFE6F\\uFF00-\\uFFEF`;

// Match http(s) URLs while stopping before whitespace, quotes/brackets, CJK/Kana/Hangul,
// fullwidth punctuation, or Emoji pictographs so adjacent text/emojis never corrupt URLs.
export const EXPLICIT_URL_RE = new RegExp(
  `https?:\\/\\/[^${NON_URL_BOUNDARY_CHARS}]+`,
  "giu",
);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPlatformHostPattern(): string {
  const exact: string[] = [];
  const suffixes: string[] = [];
  for (const spec of PLATFORM_DOMAIN_SPECS) {
    for (const d of spec.exactDomains ?? []) {
      exact.push(d.toLowerCase());
    }
    for (const d of spec.domains ?? []) {
      suffixes.push(d.toLowerCase());
    }
  }
  const exactAlt = [...new Set(exact)]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const suffixAlt = [...new Set(suffixes)]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  return exactAlt
    ? `(?:(?:${exactAlt})|(?:(?:[a-z0-9-]+\\.)?(?:${suffixAlt})))`
    : `(?:(?:[a-z0-9-]+\\.)?(?:${suffixAlt}))`;
}

export const PLATFORM_HOST_PATTERN = buildPlatformHostPattern();

export const SCHEMELESS_PLATFORM_URL_RE = new RegExp(
  `(?:^|[^A-Za-z0-9._:/@-])(${PLATFORM_HOST_PATTERN}\\/[^${NON_URL_BOUNDARY_CHARS}]+)`,
  "giu",
);

const STARTS_WITH_NEW_URL_RE = new RegExp(
  `^(?:https?:\\/\\/|${PLATFORM_HOST_PATTERN}\\/)`,
  "i",
);
const CONTAINS_SEPARATE_URL_RE = new RegExp(
  `(?:^|[\\s\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Extended_Pictographic}【「（(\\[])(?:https?:\\/\\/|${PLATFORM_HOST_PATTERN}\\/)`,
  "iu",
);
const LINE_ENDS_WITH_URL_RE = new RegExp(
  `(?:https?:\\/\\/|${PLATFORM_HOST_PATTERN}\\/)[^${NON_URL_BOUNDARY_CHARS}]+$`,
  "iu",
);
const PURE_URL_CONTINUATION_LINE_RE =
  /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/;
const PATH_COLLECTION_TAIL_RE =
  /\/(?:item|explore|video|note|slides|status|pin|p|reel|reels|tv|shorts|detail|v|work-detail|thread|s)\/$/i;

const SIMPLE_TRAILING_PUNCT = new Set([
  ".",
  ",",
  ";",
  "!",
  "?",
  ":",
  "`",
  "'",
  "\"",
  "\\",
]);

function hasTrailingQueryAssign(prevUrl: string): boolean {
  const sepIdx = Math.max(prevUrl.lastIndexOf("&"), prevUrl.lastIndexOf("?"));
  if (sepIdx < 0) return false;
  return /[A-Za-z0-9_.-]=/.test(prevUrl.slice(sepIdx + 1));
}

function shouldHealWrappedContinuation(prevUrl: string, line: string): boolean {
  const prevHasQuery = prevUrl.includes("?");
  const prevEndsQueryStartOrSep = /[?&]$/.test(prevUrl);

  // 1. Wrap right before `?key=value` on a URL without query yet
  if (!prevHasQuery && /^\?[A-Za-z0-9_.-]+=[^\s<>"']*/.test(line)) {
    return true;
  }

  // 2. Wrap right after `?` or `&` (e.g. `.../item/<id>?\nsource=webshare&xsec_token=...`)
  if (
    prevEndsQueryStartOrSep &&
    /^(?:&?[A-Za-z0-9_.-]+=[^\s<>"']*)/.test(line)
  ) {
    return true;
  }

  // 3. Wrap right before `&key=value` when previous URL already has `?`
  if (prevHasQuery && /^&[A-Za-z0-9_.-]+=[^\s<>"']*/.test(line)) {
    return true;
  }

  const isPureUrlLine =
    PURE_URL_CONTINUATION_LINE_RE.test(line) && !line.includes("://");

  // 4. Wrap right after `=` or `%` (query value split onto next line)
  if (
    /[=%]$/.test(prevUrl) &&
    (isPureUrlLine ||
      /^[A-Za-z0-9._~%+=-]+&[A-Za-z0-9_.-]+=/.test(line) ||
      /^[A-Za-z0-9._~%+=-]{4,}(?=$|[\s\p{Script=Han}\p{Extended_Pictographic}])/u.test(
        line,
      ))
  ) {
    return true;
  }

  // 5. Wrap mid-query-value across 2+ lines (e.g. long xsec_token split mid-token).
  //    Strictly linear-time regexes (no overlapping quantifiers -> zero ReDoS risk).
  if (
    prevHasQuery &&
    !prevEndsQueryStartOrSep &&
    (/^[A-Za-z0-9._~%+-]+={0,2}&[A-Za-z0-9_.-]+=/.test(line) ||
      (isPureUrlLine &&
        hasTrailingQueryAssign(prevUrl) &&
        /^[A-Za-z0-9._~%+-]{6,}={1,2}$/.test(line)))
  ) {
    return true;
  }

  // 6. Wrap right after `/` ONLY for pure path+query or collection-ID continuations
  //    (never merge a normal completed link like `https://v.douyin.com/abc/` with
  //     a following share snippet, date code `09/23 a@b.c`, or plain prose!)
  if (
    prevUrl.endsWith("/") &&
    isPureUrlLine &&
    (/^\?[A-Za-z0-9_.-]+=/.test(line) ||
      /^[A-Za-z0-9._~%+-]+\?[A-Za-z0-9_.-]+=/.test(line) ||
      (PATH_COLLECTION_TAIL_RE.test(prevUrl) &&
        /^[A-Za-z0-9_-]{6,64}(?:\/|\?|$)/.test(line)))
  ) {
    return true;
  }

  return false;
}

/**
 * Shared bounded hard-wrap line healer used by single-link (`extractShareUrl`),
 * Web `/batch/` (`batchUrlExtractor.ts`), and Chrome MV3 Extension
 * (`urlMatcher.ts`, `tabSyncPrivacyFirewall.ts`) so no surface can drift on
 * ReDoS bounds, zero-width sanitization, or line caps.
 */
export function healHardWrappedShareText(
  rawText: string,
  options?: {
    maxScanChars?: number;
    maxScanLines?: number;
    maxHealedLineLength?: number;
  },
): {
  lines: string[];
  healedWrapCount: number;
  inputTruncated: boolean;
} {
  const maxScanChars = options?.maxScanChars ?? DEFAULT_MAX_SCAN_CHARS;
  const maxScanLines = options?.maxScanLines ?? DEFAULT_MAX_SCAN_LINES;
  const maxHealedLineLength =
    options?.maxHealedLineLength ?? MAX_HEALED_LINE_LENGTH;

  let sourceText = String(rawText ?? "");
  let inputTruncated = false;
  if (sourceText.length > maxScanChars) {
    inputTruncated = true;
    const slice = sourceText.slice(0, maxScanChars);
    const lastBreak = slice.lastIndexOf("\n");
    sourceText = lastBreak > 0 ? slice.slice(0, lastBreak) : slice;
  }
  const cleaned = sourceText.replace(ZERO_WIDTH_RE, "");
  if (!cleaned.trim()) {
    return { lines: [], healedWrapCount: 0, inputTruncated };
  }
  if (!cleaned.includes("\n") && !cleaned.includes("\r")) {
    return { lines: [cleaned.trim()], healedWrapCount: 0, inputTruncated };
  }

  const rawLines = cleaned.split(/\r?\n/);
  const healed: string[] = [];
  let healedWrapCount = 0;
  let sawBlankLine = false;
  let nonEmptySeen = 0;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) {
      sawBlankLine = true;
      continue;
    }

    if (nonEmptySeen >= maxScanLines) {
      inputTruncated = true;
      break;
    }
    nonEmptySeen++;

    if (healed.length > 0 && !sawBlankLine) {
      const prev = healed[healed.length - 1];
      if (
        prev.length <= maxHealedLineLength &&
        line.length <= maxHealedLineLength &&
        prev.length + line.length <= maxHealedLineLength &&
        prev.includes("/")
      ) {
        const tailMatch = LINE_ENDS_WITH_URL_RE.exec(prev);
        if (
          tailMatch &&
          !STARTS_WITH_NEW_URL_RE.test(line) &&
          !CONTAINS_SEPARATE_URL_RE.test(line) &&
          shouldHealWrappedContinuation(tailMatch[0], line)
        ) {
          healed[healed.length - 1] = `${prev}${line}`;
          healedWrapCount++;
          continue;
        }
      }
    }

    sawBlankLine = false;
    healed.push(line);
  }

  return { lines: healed, healedWrapCount, inputTruncated };
}

export function stripTrailingPunctuation(raw: string): string {
  const text = raw.trim();
  if (!text) return "";

  const lastCh = text[text.length - 1];
  if (
    !SIMPLE_TRAILING_PUNCT.has(lastCh) &&
    lastCh !== ")" &&
    lastCh !== "]" &&
    lastCh !== "}"
  ) {
    return text;
  }

  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  let openBrace = 0;
  let closeBrace = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(") openParen++;
    else if (ch === ")") closeParen++;
    else if (ch === "[") openBracket++;
    else if (ch === "]") closeBracket++;
    else if (ch === "{") openBrace++;
    else if (ch === "}") closeBrace++;
  }

  let end = text.length;
  while (end > 0) {
    const last = text[end - 1];
    if (SIMPLE_TRAILING_PUNCT.has(last)) {
      end--;
      continue;
    }
    if (last === ")" && closeParen > openParen) {
      closeParen--;
      end--;
      continue;
    }
    if (last === "]" && closeBracket > openBracket) {
      closeBracket--;
      end--;
      continue;
    }
    if (last === "}" && closeBrace > openBrace) {
      closeBrace--;
      end--;
      continue;
    }
    break;
  }

  return end === text.length ? text : text.slice(0, end);
}

/**
 * Extracts explicit `http(s)://` URLs and non-overlapping scheme-less known
 * platform URLs from a single healed line in strict left-to-right order.
 */
export function extractUrlCandidatesFromLine(line: string): string[] {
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

function normalizeCandidate(candidate: string): string | null {
  const hashIdx = candidate.indexOf("#");
  const withoutHash = hashIdx >= 0 ? candidate.slice(0, hashIdx) : candidate;
  const cleaned = stripTrailingPunctuation(withoutHash).trim();
  if (!cleaned) return null;
  try {
    const parsed = new URL(cleaned);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
      return null;
    }
    return cleaned;
  } catch {
    return null;
  }
}

function isPreferredPlatformHost(urlStr: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase().replace(/\.+$/, "");
    return matchPlatformDomainHost(host) !== null;
  } catch {
    return false;
  }
}

/**
 * Extract the best candidate HTTP(S) URL from raw input or mobile share text.
 * If no valid URL can be extracted, returns the cleaned trimmed input so callers
 * can apply standard validation and error reporting.
 */
export function extractShareUrl(rawInput: string | null | undefined): string {
  const { lines } = healHardWrappedShareText(String(rawInput ?? ""));
  if (lines.length === 0) return "";
  const raw = lines.join("\n");

  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (val: string) => {
    const normalized = normalizeCandidate(val);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };

  for (const match of raw.matchAll(EXPLICIT_URL_RE)) {
    if (match[0]) pushCandidate(match[0]);
  }

  for (const match of raw.matchAll(SCHEMELESS_PLATFORM_URL_RE)) {
    const bare = match[1];
    if (!bare) continue;
    // Skip matches that are already part of an explicit `http(s)://` match.
    const idx = match.index ?? 0;
    const prefix = raw.slice(Math.max(0, idx - 8), idx + (match[0].length - bare.length));
    if (/:\/\/$/i.test(prefix)) continue;
    pushCandidate(`https://${bare}`);
  }

  if (candidates.length > 0) {
    const preferred = candidates.find(isPreferredPlatformHost);
    return preferred ?? candidates[0];
  }

  const hashIdx = raw.indexOf("#");
  return stripTrailingPunctuation(hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
}

/**
 * Pure share-text URL extractor for messy mobile & desktop clipboard payloads
 * (Douyin, Xiaohongshu, Kuaishou, Bilibili, TikTok, X, YouTube, etc.).
 *
 * Domain matching is derived from `PLATFORM_DOMAIN_SPECS` SSOT (preserving
 * the frozen gateway exclusion for `xhs.com` and dropping unregistered domains).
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
} from "../core/platformDomains";

const ZERO_WIDTH_RE = /[\u200B-\u200D\u200E\u200F\u2060\uFEFF]/g;

// Match http(s) URLs while stopping before whitespace, quotes/brackets, CJK/Kana/Hangul,
// fullwidth punctuation, or Emoji pictographs so adjacent text/emojis never corrupt URLs.
const EXPLICIT_URL_RE =
  /https?:\/\/[^\s<>"'\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}\u2014\u2018-\u201D\u2026\u203B\u2600-\u27BF\u3000-\u303F\uFE00-\uFE0F\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF]+/giu;

const URL_CONTINUATION_TAIL_RE =
  /(?:https?:\/\/|(?:\b(?:www|m|v|h5|vm|vt|mobile|share|live)\.)?[a-z0-9.-]+\.[a-z]{2,}\/)[^\s<>"']*$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSchemelessHostRegex(): RegExp {
  const suffixSet = new Set<string>();
  const exactSet = new Set<string>();
  for (const spec of PLATFORM_DOMAIN_SPECS) {
    for (const d of spec.domains ?? []) {
      suffixSet.add(d.toLowerCase());
    }
    for (const d of spec.exactDomains ?? []) {
      exactSet.add(d.toLowerCase());
    }
  }
  const suffixAlt = [...suffixSet]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const exactAlt = [...exactSet]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const hostPattern = exactAlt
    ? `(?:(?:${exactAlt})|(?:(?:[a-z0-9-]+\\.)?(?:${suffixAlt})))`
    : `(?:(?:[a-z0-9-]+\\.)?(?:${suffixAlt}))`;
  return new RegExp(
    `(?:^|[^A-Za-z0-9._:/@-])(${hostPattern}\\/[^\\s<>"'\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Extended_Pictographic}\\u2014\\u2018-\\u201D\\u2026\\u203B\\u2600-\\u27BF\\u3000-\\u303F\\uFE00-\\uFE0F\\uFE10-\\uFE1F\\uFE30-\\uFE6F\\uFF00-\\uFFEF]+)`,
    "giu",
  );
}

const SCHEMELESS_SHORT_RE = buildSchemelessHostRegex();
const PLATFORM_HOST_ALT = (() => {
  const hosts: string[] = [];
  for (const spec of PLATFORM_DOMAIN_SPECS) {
    for (const d of spec.exactDomains ?? []) hosts.push(escapeRegExp(d.toLowerCase()));
    for (const d of spec.domains ?? []) hosts.push(`(?:[a-z0-9-]+\\.)?${escapeRegExp(d.toLowerCase())}`);
  }
  return hosts.join("|");
})();
const STARTS_WITH_NEW_URL_RE = new RegExp(
  `^(?:https?:\\/\\/|${PLATFORM_HOST_ALT}\\/)`,
  "i",
);
const CONTAINS_SEPARATE_URL_RE = new RegExp(
  `(?:^|[\\s\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Extended_Pictographic}【「（(\\[])(?:https?:\\/\\/|${PLATFORM_HOST_ALT}\\/)`,
  "iu",
);
const PURE_URL_CONTINUATION_LINE_RE =
  /^[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+$/;
const PATH_COLLECTION_TAIL_RE =
  /\/(?:item|explore|video|note|slides|status|pin|p|reel|reels|tv|shorts|detail|v)\/$/i;

function healSingleShareWrap(raw: string): string {
  if (!raw.includes("\n") && !raw.includes("\r")) return raw;
  const lines = raw.split(/\r?\n/);
  const merged: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      merged.push("");
      continue;
    }
    if (merged.length > 0 && merged[merged.length - 1]) {
      const prev = merged[merged.length - 1];
      const prevTailMatch = URL_CONTINUATION_TAIL_RE.exec(prev);
      if (
        prevTailMatch &&
        !STARTS_WITH_NEW_URL_RE.test(trimmed) &&
        !CONTAINS_SEPARATE_URL_RE.test(trimmed)
      ) {
        const prevUrl = prevTailMatch[0];
        const prevHasQuery = prevUrl.includes("?");
        const prevEndsQueryStartOrSep = /[?&]$/.test(prevUrl);
        const prevEndsAssignOrPct = /[=%]$/.test(prevUrl);
        const prevEndsSlash = prevUrl.endsWith("/");
        const isPureUrlLine =
          PURE_URL_CONTINUATION_LINE_RE.test(trimmed) &&
          !trimmed.includes("://");

        const nextStartsNewQuery =
          !prevHasQuery && /^\?[A-Za-z0-9_.-]+=[^\s<>"']*/.test(trimmed);
        const nextStartsQueryPair =
          prevEndsQueryStartOrSep &&
          /^(?:&?[A-Za-z0-9_.-]+=[^\s<>"']*)/.test(trimmed);
        const nextStartsAmpParam =
          prevHasQuery && /^&[A-Za-z0-9_.-]+=[^\s<>"']*/.test(trimmed);
        const nextContinuesAfterAssignOrPct =
          prevEndsAssignOrPct &&
          (isPureUrlLine ||
            /^[A-Za-z0-9._~%+=-]+&[A-Za-z0-9_.-]+=/.test(trimmed) ||
            /^[A-Za-z0-9._~%+=-]{4,}(?=$|[\s\p{Script=Han}\p{Extended_Pictographic}])/u.test(
              trimmed,
            ));
        const nextContinuesMidQueryValue =
          prevHasQuery &&
          !prevEndsQueryStartOrSep &&
          (/^[A-Za-z0-9._~%+-]+(?:&[A-Za-z0-9_.-]+=|[A-Za-z0-9._~%+-]*=&[A-Za-z0-9_.-]+=)/.test(
            trimmed,
          ) ||
            (isPureUrlLine &&
              /[A-Za-z0-9_.-]=[^&]*$/.test(prevUrl) &&
              /^[A-Za-z0-9._~%+-]{6,}={1,2}$/.test(trimmed)));
        const nextContinuesAfterSlash =
          prevEndsSlash &&
          isPureUrlLine &&
          (/^\?[A-Za-z0-9_.-]+=/.test(trimmed) ||
            /^[A-Za-z0-9._~%+-]+\?[A-Za-z0-9_.-]+=/.test(trimmed) ||
            (PATH_COLLECTION_TAIL_RE.test(prevUrl) &&
              /^[A-Za-z0-9_-]{6,64}(?:\/|\?|$)/.test(trimmed)));

        if (
          nextStartsNewQuery ||
          nextStartsQueryPair ||
          nextStartsAmpParam ||
          nextContinuesAfterAssignOrPct ||
          nextContinuesMidQueryValue ||
          nextContinuesAfterSlash
        ) {
          merged[merged.length - 1] = `${prev}${trimmed}`;
          continue;
        }
      }
    }
    merged.push(trimmed);
  }
  return merged.join("\n");
}

function stripTrailingPunctuation(raw: string): string {
  let text = raw.trim();
  while (text.length > 0) {
    const last = text[text.length - 1];
    if (/[.,;!?:`'"\\]/.test(last)) {
      text = text.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (text.match(/\(/g) || []).length;
      const closes = (text.match(/\)/g) || []).length;
      if (closes > opens) {
        text = text.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (text.match(/\[/g) || []).length;
      const closes = (text.match(/\]/g) || []).length;
      if (closes > opens) {
        text = text.slice(0, -1);
        continue;
      }
    }
    if (last === "}") {
      const opens = (text.match(/\{/g) || []).length;
      const closes = (text.match(/\}/g) || []).length;
      if (closes > opens) {
        text = text.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return text;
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
  const cleaned = String(rawInput ?? "").replace(ZERO_WIDTH_RE, "").trim();
  if (!cleaned) return "";
  const raw = healSingleShareWrap(cleaned);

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

  for (const match of raw.matchAll(SCHEMELESS_SHORT_RE)) {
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

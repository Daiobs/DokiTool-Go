/**
 * Pure share-text URL extractor for messy mobile & desktop clipboard payloads
 * (Douyin, Xiaohongshu, Kuaishou, Bilibili, TikTok, X, YouTube, etc.).
 *
 * Handles:
 * - Zero-width / invisible format characters (`\u200B`, `\uFEFF`, `\u2060`, etc.)
 * - Adjacent Emoji / pictographs (`https://xhslink.com/a/abc🔥`)
 * - Trailing ASCII & CJK punctuation (`.,;!?)}\]}'":`)
 * - Scheme-less known platform short links (`v.douyin.com/xxxx/`, `xhslink.com/a/xxxx`, `b23.tv/xxxx`, etc.)
 * - Multi-URL chat snippets: prefers the first recognized supported-platform URL
 *   over unrelated links (e.g., ads or profiles before the media share link).
 */

const ZERO_WIDTH_RE = /[\u200B-\u200D\u200E\u200F\u2060\uFEFF]/g;

// Match http(s) URLs while stopping before whitespace, quotes/brackets, CJK/fullwidth punctuation,
// or Emoji pictographs so adjacent emojis do not corrupt the URL path/token.
const EXPLICIT_URL_RE =
  /https?:\/\/[^\s<>"'\p{Script=Han}\p{Extended_Pictographic}\u2014\u2018-\u201D\u2026\u203B\u3000-\u303F\uFE00-\uFE0F\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF]+/giu;

// Known share short-link & primary platform hosts that users frequently paste without `https://`.
const SCHEMELESS_SHORT_RE =
  /(?:^|[\s:：,，;；(\[（【])((?:(?:www|m|v|h5|vm|vt|mobile|share|live)\.)?(?:douyin\.com|iesdouyin\.com|kuaishou\.com|chenzhongtech\.com|bilibili\.com|b23\.tv|xiaohongshu\.com|xhslink\.com|toutiao\.com|weibo\.com|weibo\.cn|pipix\.com|ippzone\.com|xiaochuankeji\.cn|pinterest\.com|pin\.it|tiktok\.com|x\.com|twitter\.com|t\.co|youtube\.com|youtu\.be|instagram\.com|instagr\.am|facebook\.com|fb\.watch|tumblr\.com)\/[^\s<>"'\p{Script=Han}\p{Extended_Pictographic}\u2014\u2018-\u201D\u2026\u203B\u3000-\u303F\uFE00-\uFE0F\uFE10-\uFE1F\uFE30-\uFE6F\uFF00-\uFFEF]+)/giu;

const PREFERRED_PLATFORM_SUFFIXES = [
  "douyin.com",
  "iesdouyin.com",
  "kuaishou.com",
  "chenzhongtech.com",
  "bilibili.com",
  "b23.tv",
  "xiaohongshu.com",
  "xhslink.com",
  "toutiao.com",
  "weibo.com",
  "weibo.cn",
  "pipix.com",
  "ippzone.com",
  "xiaochuankeji.cn",
  "pinterest.com",
  "pin.it",
  "tiktok.com",
  "x.com",
  "twitter.com",
  "t.co",
  "youtube.com",
  "youtu.be",
  "instagram.com",
  "instagr.am",
  "facebook.com",
  "fb.watch",
  "tumblr.com",
] as const;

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
    return PREFERRED_PLATFORM_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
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
  const raw = String(rawInput ?? "").replace(ZERO_WIDTH_RE, "").trim();
  if (!raw) return "";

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

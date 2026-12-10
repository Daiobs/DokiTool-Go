// Single-source-of-truth 18-platform domain matching table shared by Web SPA
// (`parseHelpers.ts`, `batchUrlExtractor.ts`) and Chrome MV3 Extension
// (`urlMatcher.ts`).
//
// Parity with `backend/config/platforms.json` is enforced by
// `frontend/tests/platform-catalog-parity.test.mjs`.

export const SUPPORTED_PLATFORM_IDS = [
  "douyin",
  "kuaishou",
  "bilibili",
  "xiaohongshu",
  "toutiao",
  "weibo",
  "pipixia",
  "pipigx",
  "zuiyou",
  "pinterest",
  "tiktok",
  "jimeng",
  "doubao",
  "x",
  "youtube",
  "instagram",
  "facebook",
  "tumblr",
] as const;

export type PlatformId = (typeof SUPPORTED_PLATFORM_IDS)[number];

export interface PlatformDomainSpec {
  readonly id: PlatformId;
  readonly label: string;
  readonly domains?: readonly string[];
  readonly exactDomains?: readonly string[];
}

export const PLATFORM_DOMAIN_SPECS: readonly PlatformDomainSpec[] = [
  {
    id: "douyin",
    label: "抖音",
    domains: ["douyin.com", "iesdouyin.com"],
  },
  {
    id: "kuaishou",
    label: "快手",
    domains: ["kuaishou.com"],
  },
  {
    id: "bilibili",
    label: "B站",
    domains: ["bilibili.com", "b23.tv"],
  },
  {
    id: "xiaohongshu",
    label: "小红书",
    domains: ["xiaohongshu.com", "xhslink.com", "rednote.com"],
  },
  {
    id: "toutiao",
    label: "今日头条",
    domains: ["toutiao.com", "toutiaoimg.com"],
  },
  {
    id: "weibo",
    label: "微博",
    domains: ["weibo.com", "weibo.cn"],
  },
  {
    id: "pipixia",
    label: "皮皮虾",
    domains: ["pipix.com"],
  },
  {
    id: "pipigx",
    label: "皮皮搞笑",
    domains: ["pipigx.com", "ippzone.com"],
  },
  {
    id: "zuiyou",
    label: "最右",
    domains: ["izuiyou.com"],
    exactDomains: ["share.xiaochuankeji.cn"],
  },
  {
    id: "pinterest",
    label: "Pinterest",
    domains: [
      "pinterest.com",
      "pin.it",
      "pinterest.co.uk",
      "pinterest.ca",
      "pinterest.jp",
      "pinterest.de",
      "pinterest.fr",
      "pinterest.es",
      "pinterest.it",
      "pinterest.com.au",
      "pinterest.com.mx",
    ],
  },
  {
    id: "tiktok",
    label: "TikTok",
    domains: ["tiktok.com"],
  },
  {
    id: "jimeng",
    label: "即梦",
    exactDomains: ["jimeng.jianying.com", "dreamina.capcut.com"],
  },
  {
    id: "doubao",
    label: "豆包",
    exactDomains: ["doubao.com", "www.doubao.com"],
  },
  {
    id: "x",
    label: "X",
    domains: ["x.com", "twitter.com", "t.co"],
  },
  {
    id: "youtube",
    label: "YouTube",
    domains: ["youtube.com", "youtu.be"],
  },
  {
    id: "instagram",
    label: "Instagram",
    domains: ["instagram.com", "instagr.am"],
  },
  {
    id: "facebook",
    label: "Facebook",
    exactDomains: [
      "www.facebook.com",
      "facebook.com",
      "m.facebook.com",
      "web.facebook.com",
      "fb.watch",
    ],
  },
  {
    id: "tumblr",
    label: "Tumblr",
    domains: ["tumblr.com"],
  },
] as const;

export const PLATFORM_DOMAIN_SPEC_IDS: ReadonlySet<string> = new Set(
  SUPPORTED_PLATFORM_IDS,
);

/**
 * Matches a normalized lowercase hostname against `PLATFORM_DOMAIN_SPECS`
 * using exact-host semantics for `exactDomains` and apex/subdomain semantics
 * for `domains`.
 */
export function matchPlatformDomainHost(
  rawHost: string,
): PlatformDomainSpec | null {
  const host = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return null;
  for (const spec of PLATFORM_DOMAIN_SPECS) {
    if (spec.exactDomains?.some((exact) => host === exact)) {
      return spec;
    }
    if (
      spec.domains?.some(
        (domain) => host === domain || host.endsWith(`.${domain}`),
      )
    ) {
      return spec;
    }
  }
  return null;
}

export type ClientAssistedParseKind = "youtube_helper" | "tiktok_helper";

/**
 * Pure synchronous routing check for platforms with client-assisted extension
 * parsing (YouTube & TikTok) using the canonical `PLATFORM_DOMAIN_SPECS` SSOT.
 */
export function detectClientAssistedParseKind(
  rawUrl: string,
  selectedPlatform: string,
): ClientAssistedParseKind | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const spec = matchPlatformDomainHost(parsed.hostname);
    if (!spec) return null;
    if (selectedPlatform !== "all" && selectedPlatform !== spec.id) {
      return null;
    }
    if (spec.id === "youtube") return "youtube_helper";
    if (spec.id === "tiktok") return "tiktok_helper";
  } catch {}
  return null;
}

// Web SPA 18-platform domain matching table.
//
// Extends the frozen 16-platform `core/platformDomains.ts` module (shared with
// Chrome MV3 Extension v0.1.14) with pure-Web core platforms (`jimeng`, `doubao`)
// so Web domain recognition stays in 100% parity with `backend/config/platforms.json`
// while keeping the shipped Chrome MV3 extension bundle byte-for-byte unchanged.

import {
  PLATFORM_DOMAIN_SPECS as EXTENSION_PLATFORM_DOMAIN_SPECS,
  detectClientAssistedParseKind,
  type ClientAssistedParseKind,
  type PlatformDomainSpec as ExtensionPlatformDomainSpec,
} from "../core/platformDomains";

export { detectClientAssistedParseKind, type ClientAssistedParseKind };

export const WEB_SUPPORTED_PLATFORM_IDS = [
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

export type WebPlatformId = (typeof WEB_SUPPORTED_PLATFORM_IDS)[number];

export interface WebPlatformDomainSpec {
  readonly id: WebPlatformId;
  readonly label: string;
  readonly domains?: readonly string[];
  readonly exactDomains?: readonly string[];
}

const WEB_EXTRA_DOMAIN_SPECS: readonly WebPlatformDomainSpec[] = [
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
];

const EXTENSION_SPEC_BY_ID = new Map<string, ExtensionPlatformDomainSpec>(
  EXTENSION_PLATFORM_DOMAIN_SPECS.map((spec) => [spec.id, spec]),
);
const WEB_EXTRA_BY_ID = new Map<string, WebPlatformDomainSpec>(
  WEB_EXTRA_DOMAIN_SPECS.map((spec) => [spec.id, spec]),
);

export const WEB_PLATFORM_DOMAIN_SPECS: readonly WebPlatformDomainSpec[] =
  WEB_SUPPORTED_PLATFORM_IDS.map((id) => {
    const spec = EXTENSION_SPEC_BY_ID.get(id) ?? WEB_EXTRA_BY_ID.get(id);
    if (!spec) {
      throw new Error(`Missing domain spec for web platform ${id}`);
    }
    return spec;
  });

export const WEB_PLATFORM_DOMAIN_SPEC_IDS: ReadonlySet<string> = new Set(
  WEB_SUPPORTED_PLATFORM_IDS,
);

/**
 * Matches a normalized lowercase hostname (without trailing dot) against
 * `WEB_PLATFORM_DOMAIN_SPECS` using exact-host and dot-boundary suffix matching.
 */
export function matchWebPlatformDomainHost(
  rawHost: string,
): WebPlatformDomainSpec | null {
  const host = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return null;
  for (const spec of WEB_PLATFORM_DOMAIN_SPECS) {
    if (spec.exactDomains?.includes(host)) {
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

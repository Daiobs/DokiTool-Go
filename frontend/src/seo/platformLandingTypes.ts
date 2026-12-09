import type { AppLocale } from "../types/api";

export const CORE_PLATFORM_IDS = [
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

export type CorePlatformId = (typeof CORE_PLATFORM_IDS)[number];

export type PlatformDeliveryMode =
  | "pure-web"
  | "web-and-extension"
  | "extension-required";

export interface PlatformHighlight {
  title: string;
  detail: string;
}

export interface PlatformFaqItem {
  q: string;
  a: string;
}

export interface PlatformLandingEntry {
  id: CorePlatformId;
  locale: AppLocale;
  displayName: string;
  title: string;
  metaDescription: string;
  metaKeywords: string;
  ogDescription: string;
  heroBadge: string;
  heroH1: string;
  heroDesc: string;
  inputPlaceholder: string;
  deliveryMode: PlatformDeliveryMode;
  deliveryBadge: string;
  maxQualityBadge: string;
  mediaTypesLabel: string;
  supportedDomainsNote: string;
  highlights: readonly PlatformHighlight[];
  honestLimits: string;
  steps: readonly string[];
  faqs: readonly PlatformFaqItem[];
  relatedPlatformIds: readonly CorePlatformId[];
}

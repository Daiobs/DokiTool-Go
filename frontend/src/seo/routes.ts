import type { AppLocale } from "../types/api";
import {
  CORE_PLATFORM_IDS,
  type CorePlatformId,
  type PlatformLandingEntry,
} from "./platformLandingTypes";

export const SITE_ORIGIN = "https://snap.dokitool.com";
export const SHARE_IMAGE_URL = `${SITE_ORIGIN}/social/dokitool-share-v1.png`;

const CORE_PLATFORM_ID_SET = new Set<string>(CORE_PLATFORM_IDS);

export interface AppRoute {
  kind: "home" | "platform";
  locale: AppLocale;
  platformId: CorePlatformId | null;
  path: string;
}

export interface HreflangAlternate {
  hreflang: "zh-CN" | "en" | "x-default";
  href: string;
}

export interface PageHeadMeta {
  locale: AppLocale;
  htmlLang: "zh-CN" | "en";
  ogLocale: "zh_CN" | "en_US";
  title: string;
  description: string;
  keywords: string;
  canonical: string;
  ogDescription: string;
  ogImageAlt: string;
  alternates: HreflangAlternate[];
  jsonLd: Record<string, unknown>;
}

export function isCorePlatformId(value: unknown): value is CorePlatformId {
  return typeof value === "string" && CORE_PLATFORM_ID_SET.has(value);
}

export function normalizeAppLocale(value: unknown): AppLocale {
  return value === "en" ? "en" : "zh-CN";
}

export function buildRoutePath(
  locale: AppLocale,
  platformId?: string | null,
): string {
  const safeLocale = normalizeAppLocale(locale);
  const validPlatform = isCorePlatformId(platformId) ? platformId : null;
  if (safeLocale === "en") {
    return validPlatform ? `/en/${validPlatform}/` : "/en/";
  }
  return validPlatform ? `/${validPlatform}/` : "/";
}

export function buildCanonicalUrl(
  locale: AppLocale,
  platformId?: string | null,
): string {
  return `${SITE_ORIGIN}${buildRoutePath(locale, platformId)}`;
}

export function buildHreflangAlternates(
  platformId?: string | null,
): HreflangAlternate[] {
  const validPlatform = isCorePlatformId(platformId) ? platformId : null;
  const zhUrl = buildCanonicalUrl("zh-CN", validPlatform);
  const enUrl = buildCanonicalUrl("en", validPlatform);
  return [
    { hreflang: "zh-CN", href: zhUrl },
    { hreflang: "en", href: enUrl },
    // English serves as the global international fallback for non-Chinese searchers.
    { hreflang: "x-default", href: enUrl },
  ];
}

export function parseAppRoute(pathname: string | null | undefined): AppRoute {
  const raw = typeof pathname === "string" ? pathname.trim() : "/";
  const clean = raw.split(/[?#]/, 1)[0] || "/";
  const trimmed = clean.replace(/\/index\.html$/i, "").replace(/^\/+|\/+$/g, "");

  if (!trimmed) {
    return { kind: "home", locale: "zh-CN", platformId: null, path: "/" };
  }

  const segments = trimmed.split("/").filter(Boolean);
  if (segments[0] === "en") {
    if (segments.length === 1) {
      return { kind: "home", locale: "en", platformId: null, path: "/en/" };
    }
    if (segments.length === 2 && isCorePlatformId(segments[1])) {
      return {
        kind: "platform",
        locale: "en",
        platformId: segments[1],
        path: `/en/${segments[1]}/`,
      };
    }
    return { kind: "home", locale: "en", platformId: null, path: "/en/" };
  }

  if (segments.length === 1 && isCorePlatformId(segments[0])) {
    return {
      kind: "platform",
      locale: "zh-CN",
      platformId: segments[0],
      path: `/${segments[0]}/`,
    };
  }

  return { kind: "home", locale: "zh-CN", platformId: null, path: "/" };
}

export function buildHomeHeadMeta(locale: AppLocale): PageHeadMeta {
  const safeLocale = normalizeAppLocale(locale);
  const canonical = buildCanonicalUrl(safeLocale, null);
  const alternates = buildHreflangAlternates(null);

  if (safeLocale === "en") {
    const title = "DokiTool | Watermark-Free Video & Media Parser for 16 Platforms";
    const description =
      "Free zero-cookie share-link parser for Douyin (4K pure web), YouTube (4K60 lossless mux & bilingual subtitles via Chrome MV3 extension), Bilibili, Xiaohongshu, TikTok, X, Instagram, Kuaishou, Weibo, Pinterest, Toutiao, Pipixia, Pipigx, Zuiyou, Facebook, and Tumblr.";
    const ogDescription =
      "Zero-cookie browser-direct video, album, live photo, and subtitle parser across 16 platforms with Douyin 4K pure-web downloads and YouTube 4K60 Chrome MV3 lossless muxing.";
    return {
      locale: "en",
      htmlLang: "en",
      ogLocale: "en_US",
      title,
      description,
      keywords:
        "DokiTool,video downloader,watermark-free video parser,Douyin 4K,YouTube 4K60,Bilibili 1080p DASH,Xiaohongshu Live Photo,TikTok,X,Instagram,Kuaishou,Weibo,Pinterest,Toutiao,Pipixia,Pipigx,Zuiyou,Facebook,Tumblr",
      canonical,
      ogDescription,
      ogImageAlt:
        "DokiTool multi-platform zero-cookie share-link parser for browser-direct video and image downloads.",
      alternates,
      jsonLd: {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebSite",
            "@id": `${SITE_ORIGIN}/#website`,
            name: "DokiTool",
            url: canonical,
            description: ogDescription,
            inLanguage: "en",
          },
          {
            "@type": "WebApplication",
            "@id": `${SITE_ORIGIN}/en/#application`,
            name: "DokiTool",
            url: canonical,
            description,
            applicationCategory: "MultimediaApplication",
            operatingSystem: "Web",
            isAccessibleForFree: true,
            inLanguage: "en",
            isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
          },
        ],
      },
    };
  }

  const title = "DokiTool | 短视频解析工具";
  const description =
    "DokiTool 零 Cookie 多平台分享链接解析工具：抖音 4K 无水印原画纯网页开箱即用，YouTube 4K60 官方 Chrome MV3 扩展无损合流与双语字幕导出，覆盖快手、B站、小红书、今日头条、微博、皮皮虾、皮皮搞笑、最右、Pinterest、TikTok、X、Instagram、Facebook 和 Tumblr。";
  const ogDescription =
    "零 Cookie 多平台分享链接解析工具：抖音 4K 无水印纯网页直下、YouTube 4K60 扩展无损合流与双语字幕，支持 16 大平台视频与图集直连下载。";
  return {
    locale: "zh-CN",
    htmlLang: "zh-CN",
    ogLocale: "zh_CN",
    title,
    description,
    keywords:
      "DokiTool,分享链接解析,视频解析,图片解析,抖音4K无水印,YouTube 4K60,抖音,快手,B站,小红书,今日头条,微博,皮皮虾,皮皮搞笑,最右,Pinterest,TikTok,X,YouTube,Instagram,Facebook,Tumblr",
    canonical,
    ogDescription,
    ogImageAlt:
      "DokiTool 多平台分享链接解析工具，可预览与下载作品提供的视频和图片。",
    alternates,
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebSite",
          "@id": `${SITE_ORIGIN}/#website`,
          name: "DokiTool",
          url: canonical,
          description: ogDescription,
          inLanguage: "zh-CN",
        },
        {
          "@type": "WebApplication",
          "@id": `${SITE_ORIGIN}/#application`,
          name: "DokiTool",
          url: canonical,
          description:
            "支持抖音、快手、B站、小红书、今日头条、微博、皮皮虾、皮皮搞笑、最右、Pinterest、TikTok、X、YouTube、Instagram、Facebook 和 Tumblr 的分享链接解析、资源预览与浏览器直连下载。",
          applicationCategory: "MultimediaApplication",
          operatingSystem: "Web",
          isAccessibleForFree: true,
          inLanguage: "zh-CN",
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        },
      ],
    },
  };
}

export function buildPlatformHeadMeta(
  entry: PlatformLandingEntry,
): PageHeadMeta {
  const safeLocale = normalizeAppLocale(entry.locale);
  const canonical = buildCanonicalUrl(safeLocale, entry.id);
  const homeUrl = buildCanonicalUrl(safeLocale, null);
  const alternates = buildHreflangAlternates(entry.id);
  const homeLabel = safeLocale === "en" ? "Home" : "首页";
  const ogImageAlt =
    safeLocale === "en"
      ? `DokiTool ${entry.displayName} watermark-free media parser and downloader.`
      : `DokiTool ${entry.displayName} 无水印解析与浏览器直连下载工具。`;

  return {
    locale: safeLocale,
    htmlLang: safeLocale,
    ogLocale: safeLocale === "en" ? "en_US" : "zh_CN",
    title: entry.title,
    description: entry.metaDescription,
    keywords: entry.metaKeywords,
    canonical,
    ogDescription: entry.ogDescription,
    ogImageAlt,
    alternates,
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          "@id": `${canonical}#webpage`,
          url: canonical,
          name: entry.title,
          description: entry.metaDescription,
          inLanguage: safeLocale,
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
          breadcrumb: { "@id": `${canonical}#breadcrumb` },
        },
        {
          "@type": "WebApplication",
          "@id": `${canonical}#application`,
          name: `DokiTool - ${entry.displayName}`,
          url: canonical,
          description: entry.metaDescription,
          applicationCategory: "MultimediaApplication",
          operatingSystem: "Web",
          isAccessibleForFree: true,
          inLanguage: safeLocale,
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        },
        {
          "@type": "BreadcrumbList",
          "@id": `${canonical}#breadcrumb`,
          itemListElement: [
            {
              "@type": "ListItem",
              position: 1,
              name: homeLabel,
              item: homeUrl,
            },
            {
              "@type": "ListItem",
              position: 2,
              name: entry.displayName,
              item: canonical,
            },
          ],
        },
        {
          "@type": "FAQPage",
          "@id": `${canonical}#faq`,
          inLanguage: safeLocale,
          mainEntity: entry.faqs.map((faq) => ({
            "@type": "Question",
            name: faq.q,
            acceptedAnswer: {
              "@type": "Answer",
              text: faq.a,
            },
          })),
        },
      ],
    },
  };
}

function setMetaTag(
  attr: "name" | "property",
  key: string,
  value: string,
): void {
  if (typeof document === "undefined" || !document.head) return;
  let el = document.head.querySelector<HTMLMetaElement>(
    `meta[${attr}="${key}"]`,
  );
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.setAttribute("content", value);
}

export function applyClientHeadMeta(meta: PageHeadMeta): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = meta.htmlLang;
  document.title = meta.title;
  if (!document.head) return;

  setMetaTag("name", "description", meta.description);
  setMetaTag("name", "keywords", meta.keywords);
  setMetaTag("property", "og:locale", meta.ogLocale);
  setMetaTag("property", "og:title", meta.title);
  setMetaTag("property", "og:description", meta.ogDescription);
  setMetaTag("property", "og:url", meta.canonical);
  setMetaTag("property", "og:image:alt", meta.ogImageAlt);
  setMetaTag("name", "twitter:title", meta.title);
  setMetaTag("name", "twitter:description", meta.ogDescription);
  setMetaTag("name", "twitter:image:alt", meta.ogImageAlt);

  let canonicalEl = document.head.querySelector<HTMLLinkElement>(
    'link[rel="canonical"]',
  );
  if (!canonicalEl) {
    canonicalEl = document.createElement("link");
    canonicalEl.setAttribute("rel", "canonical");
    document.head.appendChild(canonicalEl);
  }
  canonicalEl.setAttribute("href", meta.canonical);

  const existingAlternates = document.head.querySelectorAll(
    'link[rel="alternate"][hreflang]',
  );
  existingAlternates.forEach((node) => node.remove());
  for (const alt of meta.alternates) {
    const link = document.createElement("link");
    link.setAttribute("rel", "alternate");
    link.setAttribute("hreflang", alt.hreflang);
    link.setAttribute("href", alt.href);
    document.head.appendChild(link);
  }

  const ldScript = document.head.querySelector<HTMLScriptElement>(
    'script[type="application/ld+json"]',
  );
  if (ldScript) {
    ldScript.textContent = JSON.stringify(meta.jsonLd);
  }
}

export function getAllSsgRoutes(): AppRoute[] {
  const routes: AppRoute[] = [
    { kind: "home", locale: "zh-CN", platformId: null, path: "/" },
    { kind: "home", locale: "en", platformId: null, path: "/en/" },
  ];
  for (const id of CORE_PLATFORM_IDS) {
    routes.push({
      kind: "platform",
      locale: "zh-CN",
      platformId: id,
      path: `/${id}/`,
    });
    routes.push({
      kind: "platform",
      locale: "en",
      platformId: id,
      path: `/en/${id}/`,
    });
  }
  return routes;
}

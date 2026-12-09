import type { AppLocale } from "../types/api";
import {
  type CorePlatformId,
  type PlatformLandingEntry,
} from "./platformLandingTypes";
import {
  SITE_ORIGIN,
  type HreflangAlternate,
  buildBatchCanonicalUrl,
  buildBatchHreflangAlternates,
  buildCanonicalUrl,
  buildExtensionCanonicalUrl,
  buildExtensionHreflangAlternates,
  buildHreflangAlternates,
  normalizeAppLocale,
} from "./routes";

export const SHARE_IMAGE_URL = `${SITE_ORIGIN}/social/dokitool-share-v1.png`;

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

export function buildHomeHeadMeta(locale: AppLocale): PageHeadMeta {
  const safeLocale = normalizeAppLocale(locale);
  const canonical = buildCanonicalUrl(safeLocale, null);
  const alternates = buildHreflangAlternates(null);

  if (safeLocale === "en") {
    const title = "DokiTool | Watermark-Free Video & Photo Downloader (18 Platforms)";
    const description =
      "Free zero-cookie share-link parser for Douyin (4K pure web), YouTube (4K60 lossless mux & bilingual subtitles via Chrome MV3 extension), Bilibili, Xiaohongshu, TikTok, Jimeng, Doubao, X, Instagram, Kuaishou, Weibo, Pinterest, Toutiao, Pipixia, Pipigx, Zuiyou, Facebook, and Tumblr.";
    const ogDescription =
      "Zero-cookie browser-direct video, album, live photo, and subtitle parser across 18 platforms with Douyin 4K pure-web downloads and YouTube 4K60 Chrome MV3 lossless muxing.";
    return {
      locale: "en",
      htmlLang: "en",
      ogLocale: "en_US",
      title,
      description,
      keywords:
        "DokiTool,video downloader,watermark-free video parser,Douyin 4K,YouTube 4K60,Bilibili 1080p DASH,Xiaohongshu Live Photo,TikTok,Jimeng,Doubao,X,Instagram,Kuaishou,Weibo,Pinterest,Toutiao,Pipixia,Pipigx,Zuiyou,Facebook,Tumblr",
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

  const title = "DokiTool | 免费无水印视频与图集下载 - 抖音/小红书/B站/YouTube";
  const description =
    "DokiTool 零 Cookie 多平台分享链接解析工具：抖音 4K 无水印原画纯网页开箱即用，YouTube 4K60 官方 Chrome MV3 扩展无损合流与双语字幕导出，覆盖快手、B站、小红书、今日头条、微博、皮皮虾、皮皮搞笑、最右、Pinterest、TikTok、即梦、豆包、X、Instagram、Facebook 和 Tumblr。";
  const ogDescription =
    "零 Cookie 多平台分享链接解析工具：抖音 4K 无水印纯网页直下、YouTube 4K60 扩展无损合流与双语字幕，支持 18 大平台视频与图集直连下载。";
  return {
    locale: "zh-CN",
    htmlLang: "zh-CN",
    ogLocale: "zh_CN",
    title,
    description,
    keywords:
      "DokiTool,分享链接解析,视频解析,图片解析,抖音4K无水印,YouTube 4K60,抖音,快手,B站,小红书,今日头条,微博,皮皮虾,皮皮搞笑,最右,Pinterest,TikTok,即梦,豆包,X,YouTube,Instagram,Facebook,Tumblr",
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
            "支持抖音、快手、B站、小红书、今日头条、微博、皮皮虾、皮皮搞笑、最右、Pinterest、TikTok、即梦、豆包、X、YouTube、Instagram、Facebook 和 Tumblr 的分享链接解析、资源预览与浏览器直连下载。",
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

const FALLBACK_PLATFORM_NAMES: Readonly<
  Record<CorePlatformId, { zh: string; en: string }>
> = {
  douyin: { zh: "抖音", en: "Douyin" },
  kuaishou: { zh: "快手", en: "Kuaishou" },
  bilibili: { zh: "B站", en: "Bilibili" },
  xiaohongshu: { zh: "小红书", en: "Xiaohongshu" },
  toutiao: { zh: "今日头条", en: "Toutiao" },
  weibo: { zh: "微博", en: "Weibo" },
  pipixia: { zh: "皮皮虾", en: "Pipixia" },
  pipigx: { zh: "皮皮搞笑", en: "Pipigx" },
  zuiyou: { zh: "最右", en: "Zuiyou" },
  pinterest: { zh: "Pinterest", en: "Pinterest" },
  tiktok: { zh: "TikTok", en: "TikTok" },
  jimeng: { zh: "即梦", en: "Jimeng" },
  doubao: { zh: "豆包", en: "Doubao" },
  x: { zh: "X (Twitter)", en: "X (Twitter)" },
  youtube: { zh: "YouTube", en: "YouTube" },
  instagram: { zh: "Instagram", en: "Instagram" },
  facebook: { zh: "Facebook", en: "Facebook" },
  tumblr: { zh: "Tumblr", en: "Tumblr" },
};

/**
 * Lightweight platform-scoped `<head>` metadata used when a platform route
 * degrades in-place (e.g., async landing catalog chunk fails while offline or
 * mid-deploy), preventing `<head>` canonical / hreflang / title from falling
 * back to homepage metadata.
 */
export function buildPlatformFallbackHeadMeta(
  locale: AppLocale,
  platformId: CorePlatformId,
  displayName?: string,
): PageHeadMeta {
  const safeLocale = normalizeAppLocale(locale);
  const names = FALLBACK_PLATFORM_NAMES[platformId];
  const label =
    (displayName || "").trim() ||
    (safeLocale === "en" ? names.en : names.zh);
  const canonical = buildCanonicalUrl(safeLocale, platformId);
  const homeUrl = buildCanonicalUrl(safeLocale, null);
  const alternates = buildHreflangAlternates(platformId);
  const homeLabel = safeLocale === "en" ? "Home" : "首页";
  const title =
    safeLocale === "en"
      ? `${label} Watermark-Free Video & Media Parser | DokiTool`
      : `${label}无水印视频与媒体解析下载 | DokiTool`;
  const description =
    safeLocale === "en"
      ? `Zero-cookie ${label} share-link parser and browser-direct media downloader powered by DokiTool.`
      : `DokiTool 零 Cookie ${label}分享链接解析与浏览器直连下载工具。`;
  const ogImageAlt =
    safeLocale === "en"
      ? `DokiTool ${label} watermark-free media parser and downloader.`
      : `DokiTool ${label} 无水印解析与浏览器直连下载工具。`;

  return {
    locale: safeLocale,
    htmlLang: safeLocale,
    ogLocale: safeLocale === "en" ? "en_US" : "zh_CN",
    title,
    description,
    keywords:
      safeLocale === "en"
        ? `DokiTool,${label},${label} downloader,watermark-free video parser`
        : `DokiTool,${label},${label}无水印下载,${label}视频解析`,
    canonical,
    ogDescription: description,
    ogImageAlt,
    alternates,
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          "@id": `${canonical}#webpage`,
          url: canonical,
          name: title,
          description,
          inLanguage: safeLocale,
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
          breadcrumb: { "@id": `${canonical}#breadcrumb` },
        },
        {
          "@type": "WebApplication",
          "@id": `${canonical}#application`,
          name: `DokiTool - ${label}`,
          url: canonical,
          description,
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
              name: label,
              item: canonical,
            },
          ],
        },
      ],
    },
  };
}

export function buildExtensionHeadMeta(locale: AppLocale): PageHeadMeta {
  const safeLocale = normalizeAppLocale(locale);
  const canonical = buildExtensionCanonicalUrl(safeLocale);
  const homeUrl = buildCanonicalUrl(safeLocale, null);
  const alternates = buildExtensionHreflangAlternates();

  if (safeLocale === "en") {
    const title =
      "DokiTool Chrome MV3 Extension | Install, SHA-256 & Permission Audit";
    const description =
      "Install the official zero-cookie DokiTool Chrome MV3 side panel extension (fixed ID ihamkldlkdibleacagiejklpfofapkpo) for YouTube 4K60 lossless muxing, Bilibili 1080P DASH, adaptive HLS MP4 remux, and referer-protected direct downloads — with HTTPS-published ZIP SHA-256 download-integrity checksums and full manifest permission transparency.";
    const ogDescription =
      "Official zero-cookie DokiTool Chrome MV3 extension with HTTPS-published ZIP SHA-256 integrity checksums (/helper/extension-version.json), 7 minimal manifest permissions, zero content scripts, and desktop install & upgrade guide.";
    const faqs = [
      {
        q: "Why does DokiTool use Developer Mode instead of the Chrome Web Store?",
        a: "Distributing an unpacked offline ZIP with a fixed extension ID lets us ship rapid upstream parser fixes without multi-day review delays while keeping browser handshake and local settings stable across upgrades. The ZIP archive itself is not independently signed: compare your local file against the SHA-256 checksum published over HTTPS on this page (/helper/extension-version.json) to verify download integrity, and inspect manifest.json directly after extracting.",
      },
      {
        q: "Does the extension read my browser cookies or inject scripts into web pages?",
        a: "No. manifest.json declares zero cookies permission, zero content_scripts, and zero <all_urls> host wildcards. Referer DNR rules only scope to extension-initiated media requests.",
      },
      {
        q: "Can I install the Chrome extension on iPhone or Android?",
        a: "No. Chrome MV3 unpacked extensions require desktop Chrome 116+ or Microsoft Edge. Mobile users can use pure-web platforms such as Douyin 4K, Xiaohongshu, and Kuaishou directly in their phone browser.",
      },
      {
        q: "How do I upgrade without losing my task history or settings?",
        a: "Download the latest ZIP, extract it over the existing extension folder (do not create a duplicate folder), and click the Reload button on the DokiTool card in chrome://extensions.",
      },
    ];
    return {
      locale: "en",
      htmlLang: "en",
      ogLocale: "en_US",
      title,
      description,
      keywords:
        "DokiTool Chrome extension,MV3 side panel,YouTube 4K60 lossless mux,Bilibili 1080P DASH,SHA-256 verification,zero-cookie extension",
      canonical,
      ogDescription,
      ogImageAlt:
        "DokiTool official Chrome MV3 extension install guide, SHA-256 verification, and permission transparency.",
      alternates,
      jsonLd: {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": `${canonical}#webpage`,
            url: canonical,
            name: title,
            description,
            inLanguage: "en",
            isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
            breadcrumb: { "@id": `${canonical}#breadcrumb` },
          },
          {
            "@type": "SoftwareApplication",
            "@id": `${canonical}#software`,
            name: "DokiTool Chrome MV3 Extension",
            url: canonical,
            description,
            applicationCategory: "BrowserApplication",
            operatingSystem: "Windows, macOS, Linux (Desktop Chrome 116+ / Edge)",
            isAccessibleForFree: true,
            inLanguage: "en",
            isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
          },
          {
            "@type": "BreadcrumbList",
            "@id": `${canonical}#breadcrumb`,
            itemListElement: [
              { "@type": "ListItem", position: 1, name: "Home", item: homeUrl },
              {
                "@type": "ListItem",
                position: 2,
                name: "Chrome MV3 Extension",
                item: canonical,
              },
            ],
          },
          {
            "@type": "FAQPage",
            "@id": `${canonical}#faq`,
            inLanguage: "en",
            mainEntity: faqs.map((faq) => ({
              "@type": "Question",
              name: faq.q,
              acceptedAnswer: { "@type": "Answer", text: faq.a },
            })),
          },
        ],
      },
    };
  }

  const title = "DokiTool Chrome MV3 官方扩展 | 安装教程、SHA-256 校验与权限公示";
  const description =
    "下载安装 DokiTool 零 Cookie 官方 Chrome MV3 侧边栏扩展（固定 ID ihamkldlkdibleacagiejklpfofapkpo）：解锁 YouTube 4K60 无损合流、B站 1080P DASH、HLS 无损封装与防盗链直下，提供官方 HTTPS 公布的 ZIP SHA-256 下载完整性校验值、7 项最小权限公示与图文排障指南。";
  const ogDescription =
    "DokiTool 官方 Chrome MV3 扩展：提供官方 HTTPS 公布的 ZIP SHA-256 下载完整性校验值（/helper/extension-version.json）、7 项最小权限与零 Cookie / 零网页脚本注入公示、macOS/Windows 3 步安装与 2 步无损升级指南。";
  const faqs = [
    {
      q: "为什么采用离线包开发者模式安装，而不是先上 Chrome 应用商店？",
      a: "多平台接口更新频繁，离线解压包配合 manifest 固定扩展 ID 可在不等待数日审核的情况下及时发布修复，并保持网页握手与升级后的本地设置连续。ZIP 本身并非独立签名归档：请将本机文件与官方 HTTPS 站点（/helper/extension-version.json）公布的 SHA-256 比对以核验下载完整性，并可在解压后直接查阅 manifest.json 核对权限。",
    },
    {
      q: "开启开发者模式加载扩展安全吗？会读取 Cookie 或注入脚本吗？",
      a: "仅开启开发者模式本身不会降低浏览器安全性。DokiTool 扩展 manifest.json 声明零 cookies 权限、零 content_scripts、零 <all_urls> 通配符，DNR 规则仅作用于扩展自身发起的媒体下载请求。",
    },
    {
      q: "手机端（iPhone / Android）可以安装这个 Chrome 扩展吗？",
      a: "不支持。Chrome MV3 离线扩展仅适用于桌面端 Chrome 116+ 或 Microsoft Edge；手机用户可直接在浏览器中使用抖音 4K、小红书、快手等纯网页免扩展解析通道。",
    },
    {
      q: "后续升级扩展会丢失我的历史记录和设置吗？",
      a: "不会。下载新版 ZIP 解压并直接覆盖原扩展文件夹（避免产生 (1) 重复目录），再在 chrome://extensions 点击 DokiTool 卡片的刷新按钮即可无感升级。",
    },
  ];
  return {
    locale: "zh-CN",
    htmlLang: "zh-CN",
    ogLocale: "zh_CN",
    title,
    description,
    keywords:
      "DokiTool Chrome扩展,MV3侧边栏扩展,YouTube 4K60无损合流,B站1080P DASH,SHA-256校验,零Cookie扩展,开发者模式安装",
    canonical,
    ogDescription,
    ogImageAlt:
      "DokiTool 官方 Chrome MV3 扩展安装教程、SHA-256 校验与最小权限透明公示。",
    alternates,
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          "@id": `${canonical}#webpage`,
          url: canonical,
          name: title,
          description,
          inLanguage: "zh-CN",
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
          breadcrumb: { "@id": `${canonical}#breadcrumb` },
        },
        {
          "@type": "SoftwareApplication",
          "@id": `${canonical}#software`,
          name: "DokiTool Chrome MV3 官方扩展",
          url: canonical,
          description,
          applicationCategory: "BrowserApplication",
          operatingSystem: "Windows, macOS, Linux (桌面端 Chrome 116+ / Edge)",
          isAccessibleForFree: true,
          inLanguage: "zh-CN",
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        },
        {
          "@type": "BreadcrumbList",
          "@id": `${canonical}#breadcrumb`,
          itemListElement: [
            { "@type": "ListItem", position: 1, name: "首页", item: homeUrl },
            {
              "@type": "ListItem",
              position: 2,
              name: "Chrome MV3 官方扩展",
              item: canonical,
            },
          ],
        },
        {
          "@type": "FAQPage",
          "@id": `${canonical}#faq`,
          inLanguage: "zh-CN",
          mainEntity: faqs.map((faq) => ({
            "@type": "Question",
            name: faq.q,
            acceptedAnswer: { "@type": "Answer", text: faq.a },
          })),
        },
      ],
    },
  };
}

export function buildBatchHeadMeta(locale: AppLocale): PageHeadMeta {
  const safeLocale = normalizeAppLocale(locale);
  const canonical = buildBatchCanonicalUrl(safeLocale);
  const homeUrl = buildCanonicalUrl(safeLocale, null);
  const alternates = buildBatchHreflangAlternates();

  if (safeLocale === "en") {
    const title = "DokiTool Batch Parser | Parse Up to 8 Share Links Sequentially";
    const description =
      "Paste up to 8 share links or messy app share snippets from Douyin, Xiaohongshu, YouTube, Bilibili, TikTok, Jimeng, Doubao, X, Instagram, and 18 supported platforms. Sequential rate-limit-aware parsing, per-item status & retry, one-click link export, and official Chrome MV3 extension handoff.";
    const ogDescription =
      "Free zero-cookie batch media link parser (up to 8 links per batch): auto-heals wrapped share links, keeps independent status per item, exports clean URLs, and pairs with the official Chrome extension.";
    return {
      locale: "en",
      htmlLang: "en",
      ogLocale: "en_US",
      title,
      description,
      keywords:
        "DokiTool batch parser,batch video downloader,multi-link share parser,Douyin batch download,Xiaohongshu batch parser,YouTube batch extension,watermark-free batch links",
      canonical,
      ogDescription,
      ogImageAlt:
        "DokiTool Web Batch Parser for up to 8 multi-platform share links with per-item status and export.",
      alternates,
      jsonLd: {
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebPage",
            "@id": `${canonical}#webpage`,
            url: canonical,
            name: title,
            description,
            inLanguage: "en",
            isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
            breadcrumb: { "@id": `${canonical}#breadcrumb` },
          },
          {
            "@type": "WebApplication",
            "@id": `${canonical}#application`,
            name: "DokiTool Batch Parser",
            url: canonical,
            description,
            applicationCategory: "MultimediaApplication",
            operatingSystem: "Web",
            isAccessibleForFree: true,
            inLanguage: "en",
            isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
          },
          {
            "@type": "BreadcrumbList",
            "@id": `${canonical}#breadcrumb`,
            itemListElement: [
              { "@type": "ListItem", position: 1, name: "Home", item: homeUrl },
              {
                "@type": "ListItem",
                position: 2,
                name: "Batch Parser",
                item: canonical,
              },
            ],
          },
        ],
      },
    };
  }

  const title = "批量解析 | DokiTool 多平台无水印视频与图集批量解析工具";
  const description =
    "DokiTool 网页端批量解析：支持一次粘贴最多 8 条抖音、小红书、B站、即梦、豆包、YouTube、TikTok、X 等 18 个核心平台链接或 App 分享口令，自动修复换行截断与去重，单队列防限流逐条解析、保留独立状态与单条重试，支持一键复制导出全部直链或联动 Chrome 官方扩展后台无损下载。";
  const ogDescription =
    "免费免登录网页批量解析工具：单批最多 8 条链接，自动提取分享口令与修复折行，逐条展示状态并支持一键复制资源直链及扩展协同下载。";
  return {
    locale: "zh-CN",
    htmlLang: "zh-CN",
    ogLocale: "zh_CN",
    title,
    description,
    keywords:
      "DokiTool批量解析,批量视频解析,批量无水印下载,抖音批量解析,小红书批量提取,YouTube批量扩展下载,分享口令批量解析",
    canonical,
    ogDescription,
    ogImageAlt:
      "DokiTool 网页端多平台批量解析工具，单批最多 8 条链接逐条解析并保留独立状态。",
    alternates,
    jsonLd: {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "WebPage",
          "@id": `${canonical}#webpage`,
          url: canonical,
          name: title,
          description,
          inLanguage: "zh-CN",
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
          breadcrumb: { "@id": `${canonical}#breadcrumb` },
        },
        {
          "@type": "WebApplication",
          "@id": `${canonical}#application`,
          name: "DokiTool 批量解析",
          url: canonical,
          description,
          applicationCategory: "MultimediaApplication",
          operatingSystem: "Web",
          isAccessibleForFree: true,
          inLanguage: "zh-CN",
          isPartOf: { "@id": `${SITE_ORIGIN}/#website` },
        },
        {
          "@type": "BreadcrumbList",
          "@id": `${canonical}#breadcrumb`,
          itemListElement: [
            { "@type": "ListItem", position: 1, name: "首页", item: homeUrl },
            {
              "@type": "ListItem",
              position: 2,
              name: "批量解析",
              item: canonical,
            },
          ],
        },
      ],
    },
  };
}

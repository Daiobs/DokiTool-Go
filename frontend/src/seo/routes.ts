import type { AppLocale } from "../types/api";
import {
  CORE_PLATFORM_IDS,
  type CorePlatformId,
} from "./platformLandingTypes";

export const SITE_ORIGIN = "https://snap.dokitool.com";

const CORE_PLATFORM_ID_SET = new Set<string>(CORE_PLATFORM_IDS);

export interface AppRoute {
  kind: "home" | "platform" | "extension" | "batch";
  locale: AppLocale;
  platformId: CorePlatformId | null;
  path: string;
}

export interface HreflangAlternate {
  hreflang: "zh-CN" | "en" | "x-default";
  href: string;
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

export function buildExtensionRoutePath(locale: AppLocale): string {
  return normalizeAppLocale(locale) === "en" ? "/en/extension/" : "/extension/";
}

export function buildExtensionCanonicalUrl(locale: AppLocale): string {
  return `${SITE_ORIGIN}${buildExtensionRoutePath(locale)}`;
}

export function buildExtensionHreflangAlternates(): HreflangAlternate[] {
  const zhUrl = buildExtensionCanonicalUrl("zh-CN");
  const enUrl = buildExtensionCanonicalUrl("en");
  return [
    { hreflang: "zh-CN", href: zhUrl },
    { hreflang: "en", href: enUrl },
    { hreflang: "x-default", href: enUrl },
  ];
}

export function buildBatchRoutePath(locale: AppLocale): string {
  return normalizeAppLocale(locale) === "en" ? "/en/batch/" : "/batch/";
}

export function buildBatchCanonicalUrl(locale: AppLocale): string {
  return `${SITE_ORIGIN}${buildBatchRoutePath(locale)}`;
}

export function buildBatchHreflangAlternates(): HreflangAlternate[] {
  const zhUrl = buildBatchCanonicalUrl("zh-CN");
  const enUrl = buildBatchCanonicalUrl("en");
  return [
    { hreflang: "zh-CN", href: zhUrl },
    { hreflang: "en", href: enUrl },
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
    if (segments.length === 2 && segments[1] === "extension") {
      return {
        kind: "extension",
        locale: "en",
        platformId: null,
        path: "/en/extension/",
      };
    }
    if (segments.length === 2 && segments[1] === "batch") {
      return {
        kind: "batch",
        locale: "en",
        platformId: null,
        path: "/en/batch/",
      };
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

  if (segments.length === 1 && segments[0] === "extension") {
    return {
      kind: "extension",
      locale: "zh-CN",
      platformId: null,
      path: "/extension/",
    };
  }

  if (segments.length === 1 && segments[0] === "batch") {
    return {
      kind: "batch",
      locale: "zh-CN",
      platformId: null,
      path: "/batch/",
    };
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

export function getAllSsgRoutes(): AppRoute[] {
  const routes: AppRoute[] = [
    { kind: "home", locale: "zh-CN", platformId: null, path: "/" },
    { kind: "home", locale: "en", platformId: null, path: "/en/" },
    { kind: "batch", locale: "zh-CN", platformId: null, path: "/batch/" },
    { kind: "batch", locale: "en", platformId: null, path: "/en/batch/" },
    { kind: "extension", locale: "zh-CN", platformId: null, path: "/extension/" },
    { kind: "extension", locale: "en", platformId: null, path: "/en/extension/" },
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

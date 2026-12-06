import type { AppLocale } from "../types/api";
import type {
  CorePlatformId,
  PlatformLandingEntry,
} from "./platformLandingTypes";

type PlatformLandingCatalog = Readonly<
  Record<CorePlatformId, PlatformLandingEntry>
>;

let zhCatalogPromise: Promise<PlatformLandingCatalog> | null = null;
let enCatalogPromise: Promise<PlatformLandingCatalog> | null = null;
// Track bare dynamic-import failures per locale so subsequent navigation / retry /
// locale switches bypass Chromium's ESM Module Map negative cache via `?retry=<n>`
// whenever a validated same-origin `/assets/*.js` chunk URL is available.
let zhBareImportFailed = false;
let enBareImportFailed = false;
let autoRetryCounter = 0;

const SAFE_LOCAL_ASSET_CHUNK_RE = /^\/assets\/[A-Za-z0-9_.-]+\.js$/;

export function isSafeLocalAssetChunkUrl(
  url: string | null | undefined,
): url is string {
  return typeof url === "string" && SAFE_LOCAL_ASSET_CHUNK_RE.test(url);
}

export interface LoadPlatformLandingOptions {
  retryAttempt?: number;
  fallbackChunkUrl?: string | null;
}

export async function loadPlatformLandingCatalog(
  locale: AppLocale,
  options?: LoadPlatformLandingOptions,
): Promise<PlatformLandingCatalog> {
  const retryAttempt = options?.retryAttempt ?? 0;
  const fallbackUrl = options?.fallbackChunkUrl ?? null;
  const barePreviouslyFailed =
    locale === "en" ? enBareImportFailed : zhBareImportFailed;
  const shouldBypassNegativeCache =
    (retryAttempt > 0 || barePreviouslyFailed) &&
    isSafeLocalAssetChunkUrl(fallbackUrl);
  const effectiveAttempt = shouldBypassNegativeCache
    ? Math.max(retryAttempt, ++autoRetryCounter)
    : 0;

  if (locale === "en") {
    if (shouldBypassNegativeCache) {
      enCatalogPromise = null;
    }
    enCatalogPromise ??= (
      shouldBypassNegativeCache
        ? import(/* @vite-ignore */ `${fallbackUrl}?retry=${effectiveAttempt}`)
        : import("./platformLandingContent.en")
    )
      .then((mod) => mod.PLATFORM_LANDING_EN)
      .catch((error) => {
        if (!shouldBypassNegativeCache) {
          enBareImportFailed = true;
        }
        enCatalogPromise = null;
        throw error;
      });
    return enCatalogPromise;
  }
  if (shouldBypassNegativeCache) {
    zhCatalogPromise = null;
  }
  zhCatalogPromise ??= (
    shouldBypassNegativeCache
      ? import(/* @vite-ignore */ `${fallbackUrl}?retry=${effectiveAttempt}`)
      : import("./platformLandingContent.zh")
  )
    .then((mod) => mod.PLATFORM_LANDING_ZH)
    .catch((error) => {
      if (!shouldBypassNegativeCache) {
        zhBareImportFailed = true;
      }
      zhCatalogPromise = null;
      throw error;
    });
  return zhCatalogPromise;
}

export function resetPlatformLandingCache(): void {
  zhCatalogPromise = null;
  enCatalogPromise = null;
  zhBareImportFailed = false;
  enBareImportFailed = false;
  autoRetryCounter = 0;
}

export async function loadPlatformLanding(
  locale: AppLocale,
  platformId: CorePlatformId,
  options?: LoadPlatformLandingOptions,
): Promise<PlatformLandingEntry> {
  const catalog = await loadPlatformLandingCatalog(locale, options);
  return catalog[platformId];
}

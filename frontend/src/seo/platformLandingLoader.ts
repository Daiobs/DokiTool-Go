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
  const useCacheBustedRetry =
    retryAttempt > 0 && isSafeLocalAssetChunkUrl(fallbackUrl);

  if (locale === "en") {
    if (useCacheBustedRetry) {
      enCatalogPromise = null;
    }
    enCatalogPromise ??= (
      useCacheBustedRetry
        ? import(/* @vite-ignore */ `${fallbackUrl}?retry=${retryAttempt}`)
        : import("./platformLandingContent.en")
    )
      .then((mod) => mod.PLATFORM_LANDING_EN)
      .catch((error) => {
        enCatalogPromise = null;
        throw error;
      });
    return enCatalogPromise;
  }
  if (useCacheBustedRetry) {
    zhCatalogPromise = null;
  }
  zhCatalogPromise ??= (
    useCacheBustedRetry
      ? import(/* @vite-ignore */ `${fallbackUrl}?retry=${retryAttempt}`)
      : import("./platformLandingContent.zh")
  )
    .then((mod) => mod.PLATFORM_LANDING_ZH)
    .catch((error) => {
      zhCatalogPromise = null;
      throw error;
    });
  return zhCatalogPromise;
}

export function resetPlatformLandingCache(): void {
  zhCatalogPromise = null;
  enCatalogPromise = null;
}

export async function loadPlatformLanding(
  locale: AppLocale,
  platformId: CorePlatformId,
  options?: LoadPlatformLandingOptions,
): Promise<PlatformLandingEntry> {
  const catalog = await loadPlatformLandingCatalog(locale, options);
  return catalog[platformId];
}

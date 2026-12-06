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

export async function loadPlatformLandingCatalog(
  locale: AppLocale,
): Promise<PlatformLandingCatalog> {
  if (locale === "en") {
    enCatalogPromise ??= import("./platformLandingContent.en").then(
      (mod) => mod.PLATFORM_LANDING_EN,
    );
    return enCatalogPromise;
  }
  zhCatalogPromise ??= import("./platformLandingContent.zh").then(
    (mod) => mod.PLATFORM_LANDING_ZH,
  );
  return zhCatalogPromise;
}

export async function loadPlatformLanding(
  locale: AppLocale,
  platformId: CorePlatformId,
): Promise<PlatformLandingEntry> {
  const catalog = await loadPlatformLandingCatalog(locale);
  return catalog[platformId];
}

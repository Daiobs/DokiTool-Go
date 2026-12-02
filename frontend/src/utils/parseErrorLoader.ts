import { ref } from "vue";

type ParseErrorI18nModule = typeof import("./parseErrorI18n");
type ErrorGuidanceModule = typeof import("../core/media/errorGuidance");

let cachedI18n: ParseErrorI18nModule | null = null;
let i18nPromise: Promise<ParseErrorI18nModule> | null = null;

let cachedGuidance: ErrorGuidanceModule | null = null;
let guidancePromise: Promise<ErrorGuidanceModule> | null = null;

/** Reactive counter bumped whenever a lazy parse-error helper finishes loading. */
export const parseErrorModulesVersion = ref(0);

export function getLoadedParseErrorI18n(): ParseErrorI18nModule | null {
  return cachedI18n;
}

export function getLoadedErrorGuidance(): ErrorGuidanceModule | null {
  return cachedGuidance;
}

export function loadParseErrorI18n(): Promise<ParseErrorI18nModule> {
  if (cachedI18n) return Promise.resolve(cachedI18n);
  return (i18nPromise ??= import("./parseErrorI18n")
    .then((mod) => {
      cachedI18n = mod;
      parseErrorModulesVersion.value += 1;
      return mod;
    })
    .catch((err) => {
      i18nPromise = null;
      throw err;
    }));
}

export function loadErrorGuidance(): Promise<ErrorGuidanceModule> {
  if (cachedGuidance) return Promise.resolve(cachedGuidance);
  return (guidancePromise ??= import("../core/media/errorGuidance")
    .then((mod) => {
      cachedGuidance = mod;
      parseErrorModulesVersion.value += 1;
      return mod;
    })
    .catch((err) => {
      guidancePromise = null;
      throw err;
    }));
}

export function loadParseErrorHelpers(): Promise<
  [ParseErrorI18nModule, ErrorGuidanceModule]
> {
  return Promise.all([loadParseErrorI18n(), loadErrorGuidance()]);
}

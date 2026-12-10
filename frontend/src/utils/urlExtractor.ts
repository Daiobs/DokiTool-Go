// Compatibility re-export of the unified pure share-text URL extractor SSOT in
// `core/urlExtractor.ts` (shared across Web SPA, Web `/batch/`, and Chrome MV3 Extension).
export {
  DEFAULT_MAX_SCAN_CHARS,
  DEFAULT_MAX_SCAN_LINES,
  EXPLICIT_URL_RE,
  MAX_HEALED_LINE_LENGTH,
  NON_URL_BOUNDARY_CHARS,
  PLATFORM_HOST_PATTERN,
  SCHEMELESS_PLATFORM_URL_RE,
  ZERO_WIDTH_RE,
  extractShareUrl,
  extractUrlCandidatesFromLine,
  healHardWrappedShareText,
  stripTrailingPunctuation,
} from "../core/urlExtractor";

// Compatibility re-export of the unified 18-platform domain matching SSOT in
// `core/platformDomains.ts` (now shared identically by Web SPA and Chrome MV3
// Extension v0.1.19 in 100% parity with `backend/config/platforms.json`).

import {
  PLATFORM_DOMAIN_SPECS,
  PLATFORM_DOMAIN_SPEC_IDS,
  SUPPORTED_PLATFORM_IDS,
  detectClientAssistedParseKind,
  matchPlatformDomainHost,
  type ClientAssistedParseKind,
  type PlatformDomainSpec,
  type PlatformId,
} from "../core/platformDomains";

export {
  detectClientAssistedParseKind,
  type ClientAssistedParseKind,
  SUPPORTED_PLATFORM_IDS as WEB_SUPPORTED_PLATFORM_IDS,
  PLATFORM_DOMAIN_SPECS as WEB_PLATFORM_DOMAIN_SPECS,
  PLATFORM_DOMAIN_SPEC_IDS as WEB_PLATFORM_DOMAIN_SPEC_IDS,
  matchPlatformDomainHost as matchWebPlatformDomainHost,
  type PlatformId as WebPlatformId,
  type PlatformDomainSpec as WebPlatformDomainSpec,
};

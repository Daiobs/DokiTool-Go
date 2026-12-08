/**
 * Pinned Chrome MV3 extension identity derived from the static RSA SPKI
 * `manifest.key` in `frontend/scripts/build-extension.mjs`.
 *
 * Kept strictly separate from `extensionReleaseMeta.json` so extension bundles
 * never inline or execute top-level validation against `extensionReleaseMeta.json.version`,
 * allowing version-invariant content hashing (`logic_sha256`) with zero JS/chunk drift.
 */
export const EXTENSION_RELEASE_ID = "ihamkldlkdibleacagiejklpfofapkpo" as const;

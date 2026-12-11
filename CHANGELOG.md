# Changelog

All notable user-facing and operational changes to **DokiTool** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/) starting from the unified `v0.1.0` formal release baseline. Pre-`0.1.0` migration and engineering history is archived in [docs/HISTORY.md](docs/HISTORY.md).

## [0.1.21] - 2026-12-11

Production smoke/patrol verification maintenance release fixing `direct_markers:douyin` false-positive failures on CORS-403 overseas experiment nodes (`*-ov-experiment.zjcdn.com`, `#219`), while keeping Go backends (`dokitool` + `shanghai-resolver`), **Chrome MV3 Extension (`0.1.19`, `extension_zip: false`, zero extension diff)**, `platforms.json` 18-platform catalog, Unified Media API `schema_version: "1.0"`, Caddy config, and pinned runtimes (`yt-dlp 2026.12.06` / `deno 2.9.9` / `ejs 0.9.0`) unchanged.

### Highlights
- **Douyin `direct_markers` Experiment Host Parity & Negative Guard (`#219`)**:
  - Added domain-scoped `excluded_host_suffixes: ["-ov-experiment.zjcdn.com"]` under `direct_marker_platforms.douyin` in `scripts/prod-smoke/samples.json`, matching `backend/internal/platform/douyin/public_media.go` (`isExperimentZjcdnHost`).
  - Added fail-closed `excluded_host_suffixes` config validation in `scripts/prod-smoke/smoke.py` (`load_samples`) and updated `check_direct_markers` to exempt `*-ov-experiment.zjcdn.com` from `missing_marker` false positives while negatively asserting they are never illegally marked `browser_fetch="allowed"`, reporting `(N excluded withheld)` in PASS summaries.
  - Added 8-case regression and Go-to-Smoke parity coverage in `scripts/prod-smoke/test_smoke.py` and synced `scripts/prod-smoke/README.md`.

## [0.1.20] - 2026-12-11

Pre-launch reliability, cold-parse latency, in-site feedback loop, and toolchain security hardening across the Go backend (`dokitool` + `shanghai-resolver`), Web SPA (`dokitool-web`), `/monitor`, OpenAPI & smoke/patrol verification (**Chrome MV3 Extension strictly unchanged at `0.1.19`** with zero extension code diff, `extension_zip: false`, and no browser extension update required; `platforms.json` 18-platform catalog, Unified Media API `schema_version: "1.0"`, and runtime pins `yt-dlp 2026.12.06` / `deno 2.9.9` / `ejs 0.9.0` unchanged).

### Highlights
- **All-Platform Cold-Parse Latency Optimization & Guardrails (Wave 1–3, `#217`)**:
  - Added opt-in client-direct CDN DNS SWR caching (`10m` fresh + `20m` stale, fail-closed eviction on non-public IP/error, keeping server-side dialers strictly `30s` / `staleTTL=0`) in `netguard` & `shresolver`, cutting overseas Shanghai receipt DNS blocking.
  - Optimized Douyin 2K/4K failover mirror verification (`probe.go`) to skip redundant cold-storage tail `moov` reads once attempt 1 confirms an audible 2K/4K original (preserving full mute-recovery fallback), added rolling-compatible parallel Bilibili `TaskBilibiliBVID` dispatch to Shanghai, tightened Xiaohongshu CDN hedge delay (`750ms → 280ms`), eliminated Kuaishou redundant pre-GET `HEAD`, added process-local singleflight anonymous `ttwid` caching for Toutiao (strictly respecting HTTP `429` and anti-bot verification pages with zero session rotation), capped optional Weibo `ajax/statuses/show` enrichment to `600ms`, and reduced `ytengine/sizeprobe.go` tail stall (`1500ms → 350ms`).
  - Added 3-tier cold-parse latency SLO advisories (`native_go: 2500ms`, `dual_node_original: 3800ms`, `ytdlp: 5000ms`) and Douyin 2K/4K resolution reporting in `scripts/prod-smoke/smoke.py`, plus `coldP50Ms` visibility and soft SLO alerts in `/monitor`.
- **In-Site Issue Feedback Loop, Owner `/monitor` Viewer & Public Docs Convergence (`#216`)**:
  - Added bilingual in-app issue feedback modal (`POST /api/feedback`, desktop header + mobile + footer entries) with server-side EXIF stripping, JPEG EXIF Orientation auto-rotation, strict WebP/PNG/JPEG decoding & decompression-bomb guards, 30-day automatic retention + disk quota caps, dedicated `60s` upload read deadline without relaxing global `15s ReadTimeout` or strict CSP, and Owner-authenticated `/monitor` feedback list & screenshot viewer (`GET /api/monitor/feedback`, `GET /api/monitor/feedback/screenshot`).
  - Updated site privacy notices and converged `llms.txt` / `llms-full.txt` positioning for hosted service & authorized operator access; updated `ops/examples/snap.caddy` (`request_body max_size 8MB` exclusively for `/api/feedback`, preserving `512KB` for all other `/api/*` routes) and systemd `ReadWritePaths` guidance.
- **Pre-Launch Mobile/Desktop Download Stability & Post-v0.1.19 Web Closeout (`#212`, `#213`, `#215`)**:
  - Bypassed Service Worker virtual iframe downloads on mobile browsers/WebViews for CORS-readable files `<= MOBILE_BLOB_MAX_BYTES` (`150 MiB`) to eliminate Android system-downloader 404/`<未知> 0%` hijacks, fixed `selectionInFlight()` `recoveryExpired` dedup deadlock, demoted CORS-403 `*-ov-experiment.zjcdn.com` Douyin mirrors, and added Organic Effective SLA to `/monitor` (`#215`).
  - Closed out `/batch/` multi-resource delivery accounting, Live Photo honest feedback, pre-action download planning & cross-platform attribution, `/extension/` OS switcher and install/upgrade guides (`#212`), plus Stage-2 HLS/route coverage, `jimeng`/`doubao` direct markers, and deploy clean-route liveness checks (`#213`).
- **Go Toolchain Security Upgrade & Repo Governance (`#210`, `#211`, `#214`)**:
  - Upgraded pinned Go toolchain to `1.27.5` and `golang.org/x/net` to `v0.65.0` (`#214`), advanced `extensionReleaseBaseline.json` to signed `v0.1.19` (`#210`), and landed repository-native `AGENTS.md` governance and fail-closed CI/SSOT gates (`#211`).
  - **Operator Notes**: `v0.1.20` adds `/api/feedback` (`8MB` body cap in `ops/examples/snap.caddy`) and feedback storage directory (`DOKITOOL_FEEDBACK_DIR` / systemd `ReadWritePaths`) — review `caddy_config` and systemd drop-in when deploying; `shanghai-resolver` includes rolling-compatible `bilibili_bvid` support (upgrade Shanghai node alongside Tokyo backend for full Bilibili parallel speedup); Chrome MV3 Extension remains unchanged at `0.1.19`.

## [0.1.19] - 2026-12-10

Official Chrome MV3 Extension upgrade (**`0.1.14 → 0.1.19`**, `extension_zip: true`, preserving the fixed extension ID `ihamkldlkdibleacagiejklpfofapkpo` for zero-loss overwrite-and-reload upgrades) bringing full **18 core platform** parity (`jimeng`/overseas Dreamina + `doubao`) and shared share-link cleaning / English error localization across Web & Extension, paired with upstream **Deno `2.9.8 → 2.9.9`** runtime pin alignment (`runtime_pins: true`, keeping `yt-dlp 2026.12.06`, `yt-dlp/ejs 0.9.0`, `platforms.json` 18-platform catalog, Unified Media API `schema_version: "1.0"`, and all 19 `APIError.code` enum values unchanged).

### Highlights
- **Official Chrome MV3 Extension `0.1.14 → 0.1.19` & 18-Platform SSOT Parity (`#208`)**:
  - Unified Web and Extension domain recognition on the 18-platform SSOT (`frontend/src/core/platformDomains.ts`), adding `jimeng` (`jimeng.jianying.com`, `dreamina.capcut.com`) and `doubao` (`doubao.com`, `www.doubao.com`) to tab-sync privacy firewall, side-panel recognition, and context-menu workflows while updating extension manifest version to `0.1.19` (`extensionReleaseMeta.json`).
  - Added only **+2 minimal pure-HTTPS** media host permissions (`https://*.vlabvod.com/*`, `https://*.ibyteimg.com/*`; `105 → 107` total, zero `http://`, zero page/parent host leaks, zero extra permissions for `doubao`, `CLIENT_PARSE_PAGE_HOST_PERMISSIONS` unchanged), aligned Guardrail G6 CDN history exclusion (`scripts/cdn-host-policy.json`, `taskHistoryStore.ts`), and hardened hyphenated ByteDance signature query-key stripping (`x-signature`, `x-expires`).
  - Extracted shared ReDoS-safe share-text cleaning and scheme-less URL extraction (`frontend/src/core/urlExtractor.ts`) plus 64 Jimeng/Dreamina/Doubao English parse-error localizations (`frontend/src/core/media/sharedErrorI18n.ts`) for full Web/Extension parity, closed side-panel single-URL cleaning bypasses and Xiaohongshu `xsec_token` duplicate preference parity (`urlMatcher.ts`, `SidePanelApp.vue`, `tabSyncPrivacyFirewall.ts`, `SidePanelSettings.vue`), and refreshed all active UI copy, docs, and `llms*.txt` from `16` / `v0.1.14` to `18` / `v0.1.19`.
- **Upstream Runtime Pin Alignment: Deno `2.9.8 → 2.9.9` (`#207`, Issue `#9`)**:
  - Updated all 6 runtime lockfiles and active canary/watch docs (`backend/internal/platform/youtube/ejs_sandbox.go`, `.github/workflows/release-build.yml`, `.github/workflows/upstream-canary.yml`, `scripts/requirements-validation.txt`, `README.md`, `docs/UPSTREAM-CANARY.md`, `docs/UPSTREAM-WATCH.md`) to official `denoland/deno v2.9.9` binary SHA-256 digests, verified against zero-permission EJS sandbox execution and live YouTube player cipher solving (`yt-dlp 2026.12.06` and `yt-dlp/ejs 0.9.0` unchanged).
  - **Operator Notes**: `v0.1.19` includes both a Tokyo host Deno runtime pin upgrade (`2.9.8 → 2.9.9`, `runtime_pins: true`) and an official Chrome MV3 Extension release (`0.1.14 → 0.1.19`, `extension_zip: true`); advance `frontend/src/core/extensionReleaseBaseline.json` via follow-up PR only after `v0.1.19` is signed and verified in production.

## [0.1.18] - 2026-12-10

Token-authenticated Agent (`tools/dokitool-agent` CLI & Stdio MCP) client-egress cooperative parsing for **YouTube** and **TikTok**, opt-in HTTP proxy anti-SSRF boundary hardening, and backend cooperative finalize channel isolation across the Go backend (`dokitool`), Web static metadata (`llms*.txt`), OpenAPI & docs, and zero-dependency Python 3.9+ Agent package (**Chrome MV3 Extension strictly unchanged at `0.1.14`** with zero extension code diff, `extension_zip: false`, and no browser extension update required; `platforms.json` 18-platform catalog, Unified Media API `schema_version: "1.0"`, and runtime pins unchanged).

### Highlights
- **Agent CLI & Stdio MCP Client-Egress Cooperative Parsing (`YouTube` + `TikTok`, `#205`)**:
  - Added pure-stdlib `tools/dokitool-agent/client_parse.py` enabling Bearer-authenticated CLI & Stdio MCP agents (plus self-hosted/loopback instances) to run zero-cookie YouTube (`/api/youtube/context` → `TVHTML5` `youtubei/v1/player` → `/api/youtube/finalize`) and TikTok (shortlink expansion + `__UNIVERSAL_DATA_FOR_REHYDRATION__` + `/aweme/v1/play/` 302 → `/api/tiktok/finalize`) cooperative parsing directly from the agent's own network egress, including `googlevideo.com` `met` readiness pacing (`chunked_downloader.py`) and explicit `--allow-ffmpeg` high-resolution adaptive muxing.
  - Added `--client-parse {auto,only,off}` / `DOKITOOL_AGENT_CLIENT_PARSE` across `cli.py`, `mcp_server.py`, and `media_bundle.py`, with generation-aware cold-start Singleflight (`context` & anonymous `visitorData`) enforcing a hard `<= 2`-attempt stale-context refresh bound, atomic single-leader bounded server fallback probes (`<= 1` zero-retry `/api/parse` probe per platform per 60s window without polluting shared 429 pacing across healthy platforms), strict zero-fallback enforcement in `only` mode, and structured `CLIENT_EGRESS_BLOCKED` / `CLIENT_EGRESS_UNREACHABLE` (`egress_scope: "client_egress"`) attribution.
  - **Agent Client Upgrade Note**: `tools/dokitool-agent` is installed on the client side via PEP 517 (`pip install --no-deps --upgrade --force-reinstall ./tools/dokitool-agent` or `-e ./tools/dokitool-agent`); existing installations should upgrade and restart long-lived MCP processes to pick up `0.1.18`.
- **Opt-In HTTP Proxy Anti-SSRF Hardening (`tools/dokitool-agent/http_transport.py`, `#205`)**:
  - Replaced stdlib `ProxyHandler` with an explicit env-only `_ExplicitProxyHandler` paired with fail-closed `_ProxyRequiredHTTP(S)Handler` so `HTTP_PROXY` / `HTTPS_PROXY` / HTTP `ALL_PROXY` environments defer remote DNS to the configured proxy while blocking OS `proxy_bypass` silent bypasses, preserving protocol-level anti-SSRF / standard-port / redirect re-validation, rejecting unsupported `socks*` schemes with actionable diagnostics, and redacting malformed proxy URL credentials.
- **Go Backend Cooperative Finalize Hardening & Doubao Refinement (`#205`)**:
  - Physically separated authenticated vs anonymous finalize body pre-read gates (`authBodyGate` vs `bodyGate`, `512 KiB / 5s` cap), added per-key rate-limit pre-checks and charging on `413/400` pre-read failures so malformed/oversized client payloads cannot bypass key limits or pollute anonymous pools/effective SLA (`backend/internal/api/admission.go`, `apikeys.go`, `youtube_helper.go`, `tiktok_helper.go`), aligned TikTok/YouTube finalize error classification, and refined Doubao enterprise-restricted vs missing-snapshot messaging (`backend/internal/platform/doubao/parser.go`).

## [0.1.17] - 2026-12-09

New core platform expansion adding **Jimeng / Dreamina (`jimeng`)** and **Doubao (`doubao`)** — expanding the core catalog from `16` to **`18` platforms** (`13` default native Go + `5` optional `yt-dlp`) across the Go backend (`dokitool`), Web SPA (`dokitool-web`, `42` pre-rendered static pages), OpenAPI & Agent CLI/MCP (`tools/dokitool-agent`), and operational release/patrol tooling (**Chrome MV3 Extension strictly unchanged at `0.1.14`** with zero extension code diff, `extension_zip: false`, and no browser extension update required; Unified Media API `schema_version: "1.0"` and all 19 `APIError.code` enum values unchanged).

### Highlights
- **Jimeng / Dreamina CN & Overseas Dreamina (`jimeng`, native Go, `#203`)**:
  - Added full native Go parser & formatter (`backend/internal/platform/jimeng/`, `backend/internal/urlpolicy/jimeng.go`) supporting all 5 public work types (`8011` template video, `210` showcase video, `53` AI short video, `9` single image, `109` multi-image collection), bounded `/s/` shortlink resolution (`<= 3` hops, `FollowRedirects: false`, anti-SSRF pinned-IP validation), and overseas `dreamina.capcut.com` share templates.
  - Delivers original lossless PNG and highest-quality origin video byte-for-byte with deterministic priority ranking (`mp4-%02d-<shortHash>`), honest work-level `has_audio` attribution, strict hex/timestamp URL expiry extraction, `<= 50`-item truncation warnings (`ITEMS_TRUNCATED`), and Fail-Closed classification for `bdms` blocks, 429 `Retry-After`, and private/removed works.
- **Doubao (`doubao`, native Go, `#203`)**:
  - Added native Go parser & formatter (`backend/internal/platform/doubao/`, `backend/internal/urlpolicy/doubao.go`) for public `/thread/` links (`a*` / `x*` / `w*` prefixes) covering single/multi-image sets, AI videos, and mixed media via anonymous L0 JSON API with bounded SSR fallback, RFC 6265-validated per-request ephemeral anonymous `ttwid` (never persisted or logged), strict AI-output isolation (`user_type == 2`, excluding user-uploaded reference images), unified 12-call media enrichment/refresh budget, and Fail-Closed handling for expired or enterprise-restricted (`share_biz_type == 2`) shares.
- **Pure-Web Zero-Extension-Diff Delivery, 42-Route SSG & Cross-Catalog Ops Hardening (`#203`)**:
  - Added bilingual SEO landing pages (`/jimeng/`, `/en/jimeng/`, `/doubao/`, `/en/doubao/` — `42` total pre-rendered routes), `webPlatformDomains.ts` pure-Web URL/batch recognition, complete English parse-error i18n coverage (`parseErrorI18n.ts`), and refreshed OpenAPI, `llms*.txt`, patrol samples (`samples.json`), and `/monitor` catalog parity while keeping `frontend/src/extension/**` and `platformDomains.ts` strictly untouched (`0.1.14`, `status: "unchanged"`).
  - Updated `ops/examples/release.conf.example` and `ops/release/deploy.sh` defaults to `EXPECTED_PLATFORMS=18` and hardened `ops/release/rollback.sh` with offline `<binary> catalog` delta validation so emergency cross-catalog rollbacks (`18 -> 16`) succeed safely while still blocking unexpected `yt-dlp` pool degradations. **Operator note**: before deploying `v0.1.17` on hosts with an existing `/etc/dokitool/release.conf`, update `EXPECTED_PLATFORMS=18` in `/etc/dokitool/release.conf`.

## [0.1.16] - 2026-12-09

Instagram rate-limit resilience, Stage-2 YouTube local-egress capability clarity, and Web batch/archive/save-picker reliability release across the Go backend (`dokitool`), Web SPA (`dokitool-web`, 38 pre-rendered static pages), Stage-2 acceptance tooling, and `tools/dokitool-agent` CLI & Stdio MCP server (**Chrome MV3 Extension strictly unchanged at `0.1.14`** with zero extension code diff, `extension_zip: false`, and no browser extension update required; Unified Media API `schema_version: "1.0"`, `platforms.json`, and all 19 `APIError.code` enum values unchanged).

### Highlights
- **Instagram Upstream 429 Hardening, Dual-Bucket Cooldown & Symmetric Recovery (`#199`, `#201`)**:
  - Restored browser iframe Fetch Metadata headers (`Sec-Fetch-Dest: iframe`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Site: cross-site`) on Instagram `embed/captioned`, switched `/p/` posts to Embed-First (pure photo/carousel completes in 1 GET with zero `yt-dlp` / GraphQL hits), added typed 429 & GraphQL `"Rate limit exceeded"` detection, and introduced dual-bucket bounded cooldowns (`apiCooldown` `[15s, 120s]`, `embedCooldown` `[15s, 60s]`, live-rechecked across concurrent requests and never tripped by `LocalBusy`).
  - Recognized pinned `yt-dlp 2026.12.06` hyphenated anonymous rate-limit wording (`"exceeded the rate-limit"`) as retryable `CodeRateLimited` without misclassifying real login walls (`ytengine/slots.go`, `instagram/ytdlp.go`), and aligned `/p/` first-call Embed 429 recovery symmetrically with a healthy `yt-dlp` bucket while blocking GraphQL fan-out (`instagram/parser.go`).
- **Web Batch 429 Lock Discipline, ZIP Multi-Route Resilience & Save Picker Honest Stall Speed (`#200`, `#201`)**:
  - Added bounded automatic 429 / `RATE_LIMITED` backoff retries (`<= 2` retries, `Retry-After <= 15s`) for YouTube / TikTok cooperative batch parse paths, moved all long cooldown waits outside cross-tab Web Locks across all 5 batch pools (`useBatchParser.ts`), preserved active 429 cooldowns against out-of-order `consume` sync, dynamically re-read persisted pacing on 1s ticks, and unified the shared `120s + 250ms` `Retry-After` cap across local pacer and cross-tab coordinator (`rateLimitPacer.ts`, `batchPoolCoordinator.ts`).
  - Aligned `fetchArchiveFileWithFallback` & `streamArchiveFileToZipWriter` with non-last-route fast timeout (`8s`), last-route bounded transient retry with exact rollback, strict Fail-Closed handling on ZIP `rollbackEntry()` / `finishEntry()` sink errors, and permanent HTTP `401/403/404/410` fast-fail symmetry across single-route `fetchSegmentBlob` and HLS BYTERANGE reads (`segmentDownload.ts`, `buffered.ts`).
  - Replaced cumulative-average live speed in `savePickerTransfer.ts` with a monotonic sliding-window tracker (`2000ms` window + `500ms` heartbeat) that decays cleanly to `0 B/s` on stall, transitions to waiting status after `3s`, stops timers immediately on `abort`, and resists NTP clock rollbacks.
- **Stage-2 Acceptance `WARN` Capability Proof & Web Egress Attribution (`#199`, `#201`)**:
  - Added `data-yt-alert-kind` (`egress_verification` vs `restricted_content`) and clearer local/proxy egress attribution in `ResultSection.vue`, added Fail-Closed `WARN` degradation + `--strict-youtube-egress` + structured top-level `capability_coverage` in `scripts/prod-smoke/stage2_browser.mjs`, and synced `docs/RELEASE-RECEIPT.md` with explicit `WARN` proof boundaries and strict-mode release redlines.

## [0.1.15] - 2026-12-08

First Web-only product release under the independent product/extension versioning architecture (`product_version: 0.1.15`, **Chrome MV3 Extension unchanged at `0.1.14`** with zero extension code diff and no browser extension update required): cross-pool parallel Web batch parsing with cross-tab coordination, small-file `routeProbe` bypass with slow-primary failover, and bounded concurrent segment downloads across Web SPA (`dokitool-web`, 38 pre-rendered static pages, initial JS **`86.7 KB` gzip / `75.2 KB` Brotli**, initial CSS **`13.7 KB` gzip**) and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Go backend binaries, Chrome MV3 Extension `0.1.14`, Unified Media API `schema_version: "1.0"`, and all 19 `APIError.code` enum values unchanged).

### Highlights
- **Cross-Pool Parallel Batch Parsing & Cross-Tab Rate-Limit Coordination (`#196`)**:
  - Upgraded `/batch/` and `/en/batch/` (`useBatchParser.ts`, `BatchParsePage.vue`) to schedule up to `3` independent admission pools concurrently while preserving strict per-pool `concurrency=1`, fixed DOM card order, non-nested fallback lock transitions (TikTok 404 → `parse` and YouTube non-video → `slow_parse`), and bilingual status banners distinguishing cross-pool concurrency, rate-limit cooldown, and cross-tab waits.
  - Added `batchPoolCoordinator.ts` using Web Locks API (`navigator.locks`, automatic lock release on tab crash/close, fail-safe fallback to an abortable in-tab FIFO mutex when unavailable), non-PII same-origin `BroadcastChannel` pacer synchronization, and minimal TTL-validated `localStorage` per-pool pacer snapshots so late-opening or refreshed tabs honor active cooldowns and token consumption without inducing cross-tab `429` bursts.
- **Small-File `routeProbe` Bypass, Slow-Primary Failover & Bounded Concurrent Segment Downloads (`#197`)**:
  - Updated `routeProbe.ts` (`shouldSkipSmallFileRouteProbe`) to skip redundant range probing for known CORS-readable files `<= 2 MiB` when no backup source declares `> 2 MiB` (preserving full probing for unknown-size images and `> 2 MiB` media), and added backward-compatible `smallRouteFailover` protection in `downloads/worker.js` (`downloads-20261208.1`) and `downloads/blob.ts` so stalled or slow-trickle non-final primary routes fail over cleanly to healthy backup sources without harming single-source or slow-network users.
  - Replaced blocking upfront `HEAD` pre-scans and serial fetching in `segmentDownload.ts` / `archive.ts` with bounded concurrent segment downloads (up to `4` standalone; `2` or `1` inside ZIP batches), deterministic index-ordered reassembly, shared atomic `maxBytes` budget enforcement, faster non-final route switching (`8s`) + single transient retry on final routes, strictly monotonic progress percentages, bilingual retrying/route-switching status labels (`downloadI18n.ts`), and live segment speed reporting in `DownloadCard.vue`.
- **Signed `v0.1.14` Extension Baseline Advancement (`#195`)**:
  - Advanced `frontend/src/core/extensionReleaseBaseline.json` strictly from the dual-verified (OpenSSH Ed25519 + SLSA v1) official `v0.1.14` GitHub Release artifacts and decoupled historical `v0.1.13` migration tests onto self-contained fixtures, enabling `0.1.15+` Web-only releases to pass two-layer extension release guards with `status: "unchanged"` and `extension_zip: false`.

## [0.1.14] - 2026-12-08

Independent release architecture, Chrome MV3 extension bundle decoupling, Web UX & batch cover fixes, and Web streaming-first download & refresh-recovery release across the Go backend (`dokitool` + `shanghai-resolver`), Web SPA (`dokitool-web`, 38 pre-rendered static pages, initial JS **`86.7 KB` gzip / `75.3 KB` Brotli**, initial CSS **`13.7 KB` gzip**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, `0.1.14`, 17-file bundle, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` and all 19 `APIError.code` enum values unchanged).

### Highlights
- **Chrome MV3 Extension Bundle Decoupling & Release Surface Hardening (`#190`)**:
  - Decoupled the Chrome MV3 extension bundle from `/monitor` runtime internals (`monitor/*`) and compile-time version metadata via a dedicated owner health-pill module (`frontend/src/extension/ownerStatsCapsule.ts`) with fail-closed fallback, keeping `sidepanel` and `background` isolated from Web dashboard churn while preserving all `item.tbvideo` consumers.
  - Hardened `scripts/release-change-surface.py` extension surface closure and content-hash transitions, and added live helper ZIP smoke verification to `ops/release/deploy.sh` and `ops/release/rollback.sh`.
- **Independent Product/Extension Versioning, Two-Layer Release Guards & Rollback Sync (`#192`)**:
  - Introduced root `VERSION` as the independent product version SSOT while keeping `frontend/src/core/extensionReleaseMeta.json` as the independent extension version SSOT, enabling future Web/Backend-only releases (`product_version > extension_version`) without bumping or forcing Chrome extension updates.
  - Added two-layer extension release integrity guards (`frontend/src/core/extensionReleaseBaseline.json`, `frontend/scripts/check-extension-release-baseline.mjs`, and `scripts/build-release-manifest.py --verify-against-prev`) with deterministic `content_sha256` / `logic_sha256` hashes to block unbumped extension code changes and empty extension version bumps, plus signature-verified `--advance-from-manifest` baseline advancement (`scripts/verify-release-signature.py`).
  - Added `scripts/check-workflows.py --require-pyyaml` to CI to fail-closed on workflow YAML/shell/heredoc regressions, and hardened long-lived tab runtime metadata sync (`useExtensionRuntime.ts` / `extensionRelease.ts`) with three-state atomic rollback convergence (including clearing stale `size_bytes` when rolling back to pre-`0.1.14` payloads).
- **Web UX, Batch Anti-Hotlink Cover, Preview Clarity & Quality Preference (`#191`)**:
  - Fixed batch Weibo cover `ERR_BLOCKED_BY_ORB` broken thumbnails via `referrerpolicy="no-referrer"`, aligned honest preview labels across single-link and batch results, added direct Web cover saving (`coverDownload.ts` + batch ZIP cover support with isolated `zipBatchKey` intents), and persisted user Web quality preference (`webQualityPreference.ts`).
- **Non-File Refresh Recovery & Streaming-First Web Downloads (`#193`)**:
  - Preserved declared delivery kind (`pair` / `hls` / `segments`) on `403/410` expiry refresh recovery so non-file deliveries do not collapse into plain file descriptors.
  - Adopted `streaming-first` Web download delivery to eliminate the redundant pre-SW full-GET probe and preserved native attachment fallback on pre-`START` Service Worker failures.

## [0.1.13] - 2026-12-08

Unified `0.1.13` Web batch parsing (`/batch/` & `/en/batch/`), `/monitor` SLA & explicit failure-attribution closure, deterministic SSOT `/llms-full.txt` generation, operational robustness & release preflight hardening, and lightweight Web UX polish release across the Go backend (`dokitool` + `shanghai-resolver`), Web SPA (`dokitool-web`, 38 pre-rendered static pages, initial JS **`86.3 KB` gzip / `74.8 KB` Brotli**, initial CSS **`13.7 KB` gzip**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, 17-file bundle, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` and all 19 `APIError.code` enum values unchanged).

### Highlights
- **Explicit Failure Attribution, `/monitor` SLA Closure & Coalesce Hardening (`#184`, `#188`)**:
  - Excluded `NO_MEDIA` alongside `CONTENT_UNAVAILABLE` and client/admission noise from effective SLA calculations across backend stats, daily snapshots, generated TypeScript stats types, and `/monitor`.
  - Decoupled content/permission boundaries, unconfigured/disabled platform states, negative cache hits, client cancellations, and anti-SSRF rejections from real `upstream_failure` attribution, and fixed `agent`/`friend` role accounting and singleflight coalesced-waiter failure attribution.
  - Added mid-day partial regression alerting for `PLATFORM_CONTENT_BOUNDARY_SPIKE_*` on `/monitor` without triggering false positives on low samples.
- **Operational Robustness, Release Preflight Hardening & Lightweight Web Polish (`#185`, `#188`)**:
  - Removed dead exports in `stores/video.ts`, removed the redundant `structuredClone` polyfill in `youtube/ejs_sandbox.go`, hardened `ops/release/deploy.sh` & `rollback.sh` Phase 3.5 `runtime-pins` preflight (10-key `DOKITOOL_YTDLP_PYTHON` allowlist, systemd line continuation / `UnsetEnvironment=` / quoted `EnvironmentFile` / vendor unit fallback, fail-closed `EXPECT_YOUTUBE_HELPER=1` & `EXPECTED_PLATFORMS > 11` guard, Caddy-routed Signal 2 YouTube finalize probe, `systemctl reset-failed` rollback cleanup, and pre-`v0.1.12` compatibility), and documented `dokitool-agent` Windows file-lock boundaries.
  - Hardened cooperative extension parse cancellation serialization (`RSI-06`), homepage 429 retry/cooldown UX (`RSI-07`), and English localization for mobile Blob memory-limit errors (`RSI-10`).
- **Deterministic SSOT `/llms-full.txt` & Hosted Boundary Tightening (`#186`)**:
  - Added build-time deterministic generator (`frontend/scripts/generate-llms-full.mjs`) verified in CI, tightened `/llms.txt` hosted public boundaries, and added exact `handle /llms-full.txt` routing in `ops/examples/snap.caddy`.
- **Bilingual Web Batch Parsing `/batch/` & `/en/batch/` (`#187`)**:
  - Added dedicated SSG bilingual Web batch parsing pages (`/batch/` and `/en/batch/`, bringing total SSG pages to 38) with responsive header navigation, 8-URL hard cap, sequential `concurrency=1` queue, 5-pool client rate-limit pacing, stop/resume/single-retry controls, status/type/platform filters, pure-Web single download & multi-format export (blocking split video-only tracks from leaking while preserving native silent MP4 GIFs), and Phase 1 zero-modification official Chrome MV3 extension cooperation.
  - Unified bounded linear-time hard-wrap healing (fixing Xiaohongshu split `xsec_token`, Douyin `modal_id`, scheme-less short links, emojis, zero-width chars, and eliminating ReDoS / quadratic bracket stripping across both single-link and batch extractors) and added in-place tokenized Xiaohongshu deduplication.

## [0.1.12] - 2026-12-07

Unified `0.1.12` runtime-pin upgrade, cross-node observability & monitor SLA polish, release verification CLI, failure-recovery UX, and frontend result-workbench / homepage copy & a11y refinement release across the Go backend (`dokitool` + `shanghai-resolver`), Web SPA (`dokitool-web`, 36 pre-rendered static pages, initial JS **`83.7 KB` gzip / `72.5 KB` Brotli**, initial CSS **`12.9 KB` gzip**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, 17-file bundle, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Runtime Pin Upgrade & Verification CLI (`#176`, `#181`)**:
  - Upgraded runtime pins to `yt-dlp 2026.12.06` and `yt-dlp/ejs 0.9.0` with `esbuild` loader compatibility.
  - Added the runtime-pins verification CLI, YouTube Helper production smoke gate (`EXPECT_YOUTUBE_HELPER=1`), and cross-surface recovery regression tests.
- **Cross-Node Observability, Zero-PII Telemetry & `/monitor` SLA Polish (`#178`, `#180`)**:
  - Added cross-node worker version visibility and zero-PII scale telemetry across `dokitool` and `shanghai-resolver`.
  - Upgraded `/monitor` to prioritize SLA primary metrics, isolate synthetic patrol probes from user availability counts, de-noise transient alerts, and polish responsive zero-void grid layout.
- **OpenSSH Key Lifecycle SOP & Agent Lock Hardening (`#177`)**:
  - Documented OpenSSH Ed25519 release signing key lifecycle & rotation SOP and bounded `dokitool-agent` file-lock wait timeouts.
- **Frontend Failure-Recovery UX, Result Workbench, A11y & Layered Homepage Copy (`#179`, `#182`)**:
  - Polished parse failure recovery UX and trimmed initial bundle footprint.
  - Consolidated result-workbench styling (`resultShared.css` with scoped `--dt-*` light/dark tokens at `(0,1,0)` base specificity), unified copy toasts onto `ToastContainer`, fixed `DownloadCard` vs `CapabilityUpgradeNotice` bottom-right collision, fixed `ExtensionDownloadModal` `<summary>` focus trap and one-screen layout, fixed route-aware anchors across `/extension/` and 32 SEO platform pages, inverted dark-mode monochrome platform icons, refined layered L1/L2/L3 bilingual homepage copy & Chinese SEO `<title>`, fixed `md` (`768px`–`1023px`) header overflow, and removed personal maintainer identifier from public frontend & all 36 SSG pages while preserving `Powered by jiuhunwl` attribution.

## [0.1.11] - 2026-12-06

Unified `0.1.11` public-scale anti-abuse & fault-isolation hardening, extension trust-funnel & mobile pure-web UX polish, SSG P3 closure, and release trust-anchor parity release across the Go backend (`dokitool` + `shanghai-resolver` PullBroker isolation), Web SPA (`dokitool-web`, 36 pre-rendered static pages, initial JS **`86.2 KB` gzip / `74.0 KB` Brotli**, initial CSS **`14.4 KB` gzip**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, 17-file bundle, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Release Trust-Anchor Principal Parity & SSOT Deduplication (`#173`)**:
  - Enforced strict `allowed_signers` principal format validation (`[A-Za-z0-9._@+-]{1,128}`, rejecting wildcards, comma-separated multi-principals, and `!` negation) with `(OSError, UnicodeError)` handling across `ops/release/deploy.sh`, `ops/release/rollback.sh`, and `scripts/verify-release-signature.py`.
  - Deduplicated `scripts/check-ssot-consistency.py` `allowed_signers` parsing onto `scripts/verify-release-signature.py` while retaining explicit symlink checks.
- **Public-Scale Anti-Abuse, Fault Isolation & Edge Contract Alignment (`#172`)**:
  - Hardened anonymous admission & fairness: per-IP rate-budget charging on full singleflight coalescing overflow (`inflightPeekFull`), `SlowParse` multi-platform fair rate & per-platform queue cap with max-min active-platform wakeup, bounded negative cache capacity (`negEntries`), and pre-admission bounded finalize body gating (`bodyGate`) so slow POSTs never hold execution slots.
  - Added YouTube per-challenge singleflight with detached ref-counted `challengeFlightBatch` contexts so leader disconnects never abort surviving followers while all-caller cancellation cleans up immediately, plus offline steady-state & 100 ms live process-tree RSS capacity profiling (`backend/cmd/loadtest`).
  - Aligned `ops/examples/snap.caddy` edge `handle @api` timeouts (`response_header_timeout 180s` covering slow-pool & Owner VIP queue+execution budgets) and added `handle_errors` Unified-v1 `413 PAYLOAD_TOO_LARGE` JSON formatting with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`, guarded by `backend/internal/api/snap_caddy_contract_test.go`.
- **Extension Conversion Funnel, Mobile Pure-Web Polish, SSG P3 Closure & Private-Repo Decoupling (`#174`)**:
  - Added dedicated bilingual `/extension/` and `/en/extension/` SSG pages (expanding static pre-rendering to 36 pages with synchronized `sitemap.xml` and `llms.txt`), backed by SSOT `frontend/src/core/extensionPermissions.ts` (1:1 verified against `build-extension.mjs` `EXPECTED_PERMISSIONS` and shipped `manifest.json`), single-write clipboard helper (`frontend/src/utils/clipboard.ts`), and private-repo-safe HTTPS SHA-256 verification boundaries (with dynamic public-tree guardrails in `scripts/tests/test_private_repo_readiness.py`).
  - Polished mobile pure-web UX: share-text URL extraction (`frontend/src/utils/urlExtractor.ts`), expanded in-app WebView detection, cumulative `180 MiB` mobile Blob memory budget with `45s` iOS Safari handoff safety window and `pagehide` reclamation (`frontend/src/downloads/blob.ts`), and responsive gallery/video controls.
  - Closed remaining SSG P3 items: unified chunk manifest mapping across all 36 pre-rendered pages, negative-cache bypass on chunk retries, and degraded platform fallback head metadata.

## [0.1.10] - 2026-12-06

Unified `0.1.10` multilingual 34-page SSG & SEO/GEO, Chrome MV3 extension shell i18n, and OpenSSH Ed25519 + SLSA v1 dual-track release signing & private-repo readiness release across the Web SPA (`dokitool-web`, 34 pre-rendered static pages, initial JS **`79.8 KB` gzip / `69.1 KB` Brotli**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, 17-file bundle with `_locales/{en,zh_CN,zh_TW}`, zero permission-surface changes, zero Go backend production changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Chrome MV3 Extension Shell-Layer Bilingual i18n (`#168`)**:
  - Added Chrome native `_locales/{en,zh_CN,zh_TW}/messages.json` with `default_locale: "en"`, dynamic ZH/EN context menus, action tooltips, and SidePanel HTML title/input placeholders via `frontend/src/extension/i18n.ts`.
  - Extended `frontend/scripts/build-extension.mjs` (17-file ZIP bundle) with fail-closed `_locales` key/manifest placeholder verification and `assertNoMsgPlaceholdersInSecurityFields` to guarantee zero security-field relaxation, alongside Stage 2 browser i18n checks.
- **Multilingual Independent URLs, 34-Page SSG & 16-Platform SEO/GEO (`#169`)**:
  - Established independent Chinese (`/`) and English (`/en/`) URLs with bidirectional `hreflang` (`zh-CN` / `en` / `x-default`), 34 static pre-rendered pages (ZH/EN homepages + 16×2 differentiated non-doorway platform landing pages with lazy-loaded localized chunks), synchronized `sitemap.xml` / `robots.txt` / `llms.txt`, per-page canonical/OpenGraph/Twitter/JSON-LD metadata, and zero-reload SPA locale & route switching.
  - Added resilient platform landing async chunk failure recovery (`frontend/src/ssr/bootstrapHomeApp.ts`, `?retry=<n>` allowlisted cache-busting for Chrome's ESM Module Map, inline `[Retry]` / `[Reload page]` banner, and `online` auto-recovery) without regressing initial load budgets.
  - Updated `ops/examples/snap.caddy` (`@no_store_static` and `@no_store_entry`) to cover both 1-segment (`/*/ /*/index.html`) and 2-segment (`/en/*/ /en/*/index.html`) SSG HTML routes with `no-store`, stripped `ETag`/`Last-Modified`, and true `404` for unknown paths.
- **OpenSSH Ed25519 Release Signing & GitHub Free Private-Repo Readiness (`#170`)**:
  - Enrolled the first production Ed25519 release signing public key in `ops/release/allowed_signers` (`namespaces="dokitool-release"`, public key only) and enabled dual-track OpenSSH Ed25519 + SLSA v1 signing & fail-closed self-verification in `.github/workflows/release-build.yml` (automatically skipping Enterprise-only SLSA attestations when private or via `DOKITOOL_SKIP_SLSA_ATTESTATION=true`).
  - Added pure-stdlib `scripts/verify-release-signature.py` (`auto` / `openssh` / `slsa` / `both` modes, strict `allowed_signers` permission/symlink checks, and manifest-first SHA-256/`size_bytes` verification) integrated into both `ops/release/deploy.sh` and `ops/release/rollback.sh` (offline rollback signature verification with `--require-signature` opt-in while preserving emergency rollback to legacy unsigned releases such as `v0.1.9`).
  - Decoupled public-facing GitHub repository links, added SSOT Check #11 (`check_release_signing_ssot`), and added `DOKITOOL_DISABLE_ACTIONS_SCHEDULE` plus `ops/examples/dokitool-upstream-watch.{service,timer}.example` for Role A VPS scheduled-monitor offload.

## [0.1.9] - 2026-12-05

Unified `0.1.9` user-perceived latency, API contract & observability hardening, Douyin/YouTube/16-platform UX polish, CI consolidation, and multi-node PullBroker resilience release across the Go backend (Tokyo `dokitool` + Shanghai `shanghai-resolver`, **`shanghai_node_upgrade: required`**), Web SPA (`dokitool-web`, initial JS **`76.2 KB` gzip / `66.7 KB` Brotli**, parse-phase async JS **`72.6 KB` gzip / `62.3 KB` Brotli**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Real-User Parse Tail Latency, Deno EJS Pool & Extension Waterfall (`#159`, `#160`, `#162`)**:
  - Reduced Douyin, Bilibili, and cross-node parse tail latency with redundancy-aware backup DNS pruning (separating pruned backup cancellations from true `dns_host_timeouts` telemetry), aligned `ShanghaiAwaitBudget`, strict media header probe TLS session reuse, and higher parse-cache reuse (`#159`).
  - Introduced the zero-permission persistent Deno EJS worker pool (`B1-Lite`) and de-serialized the Chrome MV3 extension YouTube parse waterfall to cut cold/warm YouTube wait times (`#160`).
  - Refined `scripts/prod-smoke/smoke.py` so `optional_with_helper` HTTP `403 UPSTREAM_BLOCKED` downgrades cleanly to `WARN` when the companion helper probe succeeds (`#162`).
- **Unified-v1 Machine Error Contract, Anti-Abuse Guards & Cold-Latency Observability (`#164`)**:
  - Closed machine-readable HTTP error contracts (`401 UNAUTHORIZED` + `WWW-Authenticate`, `403 FORBIDDEN`, `404 NOT_FOUND`, `405 METHOD_NOT_ALLOWED`, `409 SCHEMA_VERSION_MISMATCH`, `410 ENDPOINT_GONE`, `413 PAYLOAD_TOO_LARGE`, `415 UNSUPPORTED_MEDIA_TYPE`, plus `502`/`500`/`503` retryable semantics and header-only `X-Request-Id` validation).
  - Added unauthenticated exact-path `GET /healthz` (with matching `ops/examples/snap.caddy` exact route and `/api/*` JSON `404 NOT_FOUND` static gate), `/api/resolve` cache reuse for non-Bilibili platforms, finalize CSRF and challenge caps, `ejs_pool` / `parse_latency_cold_ms` / daily cold-cache telemetry (excluding `stale-if-error` fallbacks from cold metrics), and `/monitor` Shanghai busy-state fixes.
- **Douyin 4K/2K Pure-Web UX, Offline MV3 Upgrade Flow & 16-Platform Polish (`#165`)**:
  - Improved Douyin 4K/2K pure-Web default quality selection and unified backend high-res original dimension thresholds (`probe.IsHighResOriginalDimensions`), added HTTP `200` `routeProbe` stream reuse, and wired YouTube separate-track audio auto-refresh on expired CDN URLs.
  - Added offline manual-load Chrome MV3 extension upgrade UX (versioned ZIP download filename, embedded `INSTALL-UPGRADE.txt`, duplicate-folder `(1)` pitfall notice, and SidePanel header/settings upgrade prompts) plus 20-check `check-download-headers.py` coverage and cross-platform parsing polish across 16 platforms.
- **Multi-Node PullBroker Resilience, Graceful Drain & Overseas VPS Monitor Offload (`#161`, `#166`)**:
  - Evolved `shresolver.PullBroker` for multi-node scaling (`#161`, `#166`) with independent per-node `activeClaims` and `pendingByNode` fairness caps, bounded `nodeLastClaim`/`nodeHealth` state, selective validation-failure cooldown with healthy-sibling protection on both direct-dispatch and queued paths, `X-DokiTool-Shanghai-Remaining-MS` clock-drift header, `PullWorker` graceful shutdown draining, `fetch.WithResponseHeaderTimeout`, configurable cache sizing env vars, and Role A overseas VPS upstream-monitor offload (`--trusted-actor`, `--local-state`, redacted systemd examples).
- **CI Workflow Consolidation & Speedups (`#163`)**:
  - Consolidated PR checks into a single `CI/ci-summary` job with SHA-pinned `actions/cache`, `main`-only `warm-go-race-cache` priming, faster `Gateway isolation`, narrowed `upstream-watch`, and faster Python/extension test harnesses.

## [0.1.8] - 2026-12-05

Unified `0.1.8` Phase B (client large-download throughput, streaming ZIP, adaptive HLS prefetcher, and Web/Extension/Agent architecture debt reduction) + Phase C (server-side lightweight fairness, bounded coalescing, zero-alloc contract egress validation, shared anti-SSRF `netguard`, and controlled proxy connection pooling) release across the Go backend (Tokyo `dokitool` + Shanghai `shanghai-resolver`), Web SPA (`dokitool-web`, initial JS **`76.2 KB` gzip / `66.7 KB` Brotli**, parse-phase async JS **`72.3 KB` gzip / `62.1 KB` Brotli**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Agent CLI/MCP Concurrency Safety Foundation, FFmpeg Fusion & Parallel Speedups (`#149`)**:
  - Added fail-closed concurrency primitives (`tools/dokitool-agent/file_lock.py` transactional staging/commit boundaries with cumulative byte-budget pre-reservation, atomic commit/rollback, and no-clobber preservation under `--overwrite`).
  - Added bounded parallel multi-item downloads, FFmpeg muxing pipeline fusion, and parallelized batch operations while preserving strict per-hop public-IP pinning and zero-cookie defaults.
- **Unified Streaming Producer-Consumer ZIP & OPFS Direct-Write Across Web & Extension (`#150`)**:
  - Replaced legacy `jszip` dependency with shared zero-dependency streaming ZIP (`frontend/src/core/zip/`) supporting 16 MiB end-to-end backpressure across both direct and segmented/HLS archive pipelines, File System Access API streaming writes, and OPFS fallback with automatic cleanup.
- **Extension Offscreen 2 MiB OPFS Coalescing, Modular Transport & 6-Way TS-HLS/ZIP (`#151`, `#157`)**:
  - Added caller-side 2 MiB OPFS write coalescing to cut per-chunk sync handle overhead, split offscreen transport into modular single-responsibility units, and enabled bounded 6-way TS-HLS / ZIP transfer concurrency with deterministic abort regression coverage (`#157`).
- **Extension Adaptive HLS Single-Gated Bounded Prefetcher (`#152`)**:
  - Added a single-gated bounded HLS prefetcher inside the offscreen engine with strict in-flight/byte caps, deterministic cancellation, and zero new extension permissions.
- **Web Parse-Chunk Consolidation, Lazy SidePanel Planning & Shared View SSOT (`#153`)**:
  - Consolidated fragmented parse-phase async chunks (`parsePhaseAsyncJsBytes` reduced to `72.3 KB` gzip / `62.1 KB` Brotli), deferred SidePanel download planning lazily, unified shared view-layer SSOT, and decomposed download orchestration cleanly under the zero-cycle architecture boundary gate.
- **Server-Side B2-Lite Fairness, Bounded Coalescing & Slow-Pool Alignment (`#154`)**:
  - Added per-pool `poolFairRate` fair-share limits (independent for `Parse` and `Resolve`, auto-derived from each pool's `0.5 * GlobalRPS/Burst`, headroom-guarded solo idle borrowing, and `<50%`/`>=75%` hysteresis proportional convergence under 3+ platform lockstep contention).
  - Unified `/api/parse` and `/api/resolve` under an atomic `fastPlatformBudget` per-platform concurrency bulkhead (`tryAcquireConcurrency`, zero cross-pool TOCTOU overcommit).
  - Introduced an independent bounded `coalescePool` (`GlobalConcurrency=128`, `CoalesceMaxWaitersPerKey=64`, `RuntimePolicySnapshot.Generation`-bound zero-TOCTOU join) that defers single-IP concurrency and rate budgeting solely to each request's `targetPool` with symmetrical token refunding on fallback.
  - Aligned `YouTubeEJS` outer/inner concurrency (`6 -> 4` + `EJSSandbox` `DynamicSlotPool` + `SIGHUP` sync) and added bidirectional 1-slot Owner/Anonymous mutual floor in `ytengine.DynamicSlotPool`.
- **Zero-Alloc Unified Contract Scanners & Single-Pass Egress Validation (`#155`)**:
  - Replaced hot-path schema regex/allocation checks in `backend/internal/unified` with zero-alloc ASCII scanners (`ValidateStructure100Items`: `0 B/op`, `0 allocs/op`) and `ForEachDeliverySources`, plus single-pass HTTP egress validation (`-46%` uncached fast-parse HTTP CPU) while keeping unconditional full egress & error-envelope validation and startup toggle `DOKITOOL_STRICT_CONTRACT_VALIDATION`.
- **Shared Anti-SSRF `netguard` Convergence & Controlled Proxy Connection Pooling (`#156`)**:
  - Converged duplicated anti-SSRF CIDR and bounded LRU+singleflight DNS cache logic from `fetch`, `ytengine/gate`, and `shresolver` into pure-stdlib `backend/internal/netguard` with strict per-trust-domain `*netguard.PublicDNSCache` isolation (zero global singleton).
  - Added bounded Keep-Alive connection pools for TikTok controlled proxy paths (`standardProxyRoundTrip` and `browserProxyRoundTrip`, SHA-256 proxy URL digest keys with zero plaintext credentials, `MaxConnsPerHost: 16`, `MaxIdleConnsPerHost: 4`, `IdleConnTimeout: 90s`, HTTP/2 sibling-cancel isolation, and `DOKITOOL_PROXY_POOL=off` startup rollback switch).

## [0.1.7] - 2026-12-04

Unified `0.1.7` Phase A performance, concurrency integrity, live latency surgery, and zero-sensitivity observability release across the Go backend (Tokyo `dokitool` + Shanghai `shanghai-resolver`, **`shanghai_node_upgrade: required`**), Web SPA (`dokitool-web`, initial JS **`76.2 KB` gzip / `66.6 KB` Brotli**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Dev Inner-Loop Speedup & Multi-Image Gallery `@load` Guard (`#144`)**:
  - Eliminated $O(N^2)$ `safeImageUrl` recomputation on ready multi-image galleries in `ResultGalleryCard.vue` (`10,100 -> 100` calls for 100-image galleries).
  - Deduplicated OpenAPI JSON Schema meta-validation (`check-openapi.py`: `4.80x` faster), parallelized release script tests (`test_release_scripts.py`), batched `tsc` invocations in `extension-bridge-capability-contract.test.mjs`, and sped up `go test -race` in `shresolver` and `ytengine`.
- **Agent CLI POSIX Cross-Process File Locks (`#145`)**:
  - Added pure-stdlib `tools/dokitool-agent/file_lock.py` (`fcntl.flock` + `O_NOFOLLOW` symlink rejection + `fstat == lstat` inode verification loop + canonical sorted multi-lock ordering + unlink-under-lock cleanup + interrupted `rlock.acquire()` refcount rollback) protecting concurrent `--resume` downloads, `media_bundle --overwrite` atomic swaps, and subtitle file writes across POSIX OS processes (explicitly scoping non-POSIX/Windows `fcntl=None` fallback to in-process thread serialization only), backed by real multi-process and `SIGKILL` recovery regression tests.
- **Live Latency Surgery Across Instagram, Douyin, Xiaohongshu, Bilibili & Tokyo `shresolver` DNS (`#146`)**:
  - Fixed deterministic Instagram `/p/` `LocalBusy` early-return bug that discarded in-flight `nativeCh` results without changing `/p/` routing priority.
  - Short-circuited Douyin `probe.Originals` attempt 2 strictly when attempt 1 parses a valid, audible, 64-hex-fingerprinted sub-4K `moov` (cutting sub-4K upstream dispatches by 50% while preserving full 2-dispatch recovery for 4K, silent, and anomalous objects; requires synchronized Shanghai worker upgrade).
  - Capped Douyin degraded Japan fallback probe at `2.5s` when Shanghai already timed out with verified domestic renditions (leaving Shanghai-offline fallback uncapped), and tightened Tokyo `shresolver` backup-mirror-only DNS caller timeout to `450ms` while preserving dual public-IP anti-SSRF checks and `30s` TTL.
  - Added opt-in bounded staggered CDN hedging (`750ms` delay, max `2` in-flight, HTTP `429` sequential backoff to concurrency `1`, clean `probeCtx` timeout exit) for Xiaohongshu `originVideoKey` probing.
  - Added 30s/256-entry LRU `/view` cache (`3 -> 1` upstream calls on 3-P parses), zero-JSON-roundtrip isomorphic `normalizeLegacyInMemory` (`5.35x` faster, `-71.4%` B/op, differential-verified against `legacyWire` and `php-baseline.json`), and zero-alloc `PreparePublic` fast-skip for Bilibili.
- **Zero-Sensitivity Observability Telemetry & Production-Calibrated Loadtest (`#147`)**:
  - Added YouTube Helper `Finalize` latency/outcome telemetry (rendered in `YouTubeHelperCard.vue`), persistent daily `synthetic_probe_total` and `youtube_finalize_*` / `tiktok_finalize_*` counters, heuristic `by_traffic_source` (`organic`/`patrol`/`smoke`, read-only with zero rate-limit bypass), `endpoint_signals` (`parse_requests`, `resolve_requests`, `bilibili_explicit_part_requests`, `bilibili_multi_part_parses`), and per-host `shresolver` DNS telemetry (`dns_host_timeouts`, `dns_host_errors`, `dns_non_public_rejected`) synced across `genstatstypes`, OpenAPI, and JSON Schema contracts.
  - Added `backend/cmd/loadtest -profile prod-calibrated` aligned to live Shanghai worker latency and split YouTube/Social slow pools.

## [0.1.6] - 2026-12-04

Unified `0.1.6` cross-surface adaptive HLS delegation, architecture health & legacy userscript retirement, empirical initial-load performance governance, and fail-closed public docs SSOT release across the Web SPA (`dokitool-web`, initial JS **`76.2 KB` gzip / `66.7 KB` Brotli**), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes, zero Go backend production changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Web + Connected Extension Adaptive HLS Delegation & Exhaustive Bridge Contract (`#139`)**:
  - Unlocked Web + Connected Extension adaptive HLS (`hls_download`) lossless MP4 remuxing for whitelisted hosts (Pinterest `v1.pinimg.com`, X `video.twimg.com`) strictly gated by live extension handshake capabilities (`capabilities` containing `hls_download`) while degrading honestly with upgrade guidance when connected to older `v0.1.5` extensions or unwhitelisted Tier-2 CDNs.
  - Established compile-time exhaustive bridge contracts (`frontend/src/core/extensionBridgeContract.ts`, `AssertTrue<IsExactEqual<...>>` in `protocol.ts`, and `WEB_BRIDGE_ENQUEUE_HANDLERS` in `webExternalBridge.ts`) verified by positive/negative `tsc` compilation tests, deriving advertised `WEB_EXT_PING` capabilities directly from active handlers.
  - Hardened bridge handshake causal ordering in `extensionBridge.ts` & `useExtensionRuntime.ts` with separated `latestAuthoritativeSeq` and `latestLiveResponseSeq` watermarks (preventing stale Ping/RPC timeouts after newer live RPCs from falsely disconnecting the bridge without blocking in-flight capability commits).
  - Extracted `frontend/src/composables/download/extensionBridgeRunner.ts` with fail-closed post-acknowledgement task reconciliation (`unconfirmedExtTasks`): reconnect auto-reattach/completed-adopt, confirmed cancel verification (`cancelled:false` status probe, cancel RPC failure/timeout fail-closed blocking), and optional-extension fallback guards preventing duplicate downloads.
- **Architecture Health, Legacy Userscript Shell Retirement & Cross-Module Drift Fixes (`#140`)**:
  - Retired the obsolete Tampermonkey/`GM_xmlhttpRequest` runtime compatibility layer from `youtubeHelperCore.js` and `youtubeExtensionBridge.ts` while preserving the native MV3 Offscreen engine intact.
  - Broke the `uiTargetHelpers.ts <-> targetSpecBuilder.ts` circular dependency by extracting `targetContext.ts` and `sidePanelHost.ts`, added a zero-cycle DFS gate over `src/extension/**/*.{ts,js}` in `frontend/scripts/check-architecture-boundaries.mjs`, and cleaned stale `hlsOptions` representation IDs across 403/410 refreshes in `specRefresher.ts`.
- **Dual-Tier Web Load Budget & Initial-Load Latency Optimization (`#141`)**:
  - Recalibrated `frontend/scripts/check-load-budget.mjs` with empirical dual-tier soft/hard gzip budgets (`120 KB` / `150 KB` initial JS) plus Brotli transfer and `parsePhaseAsyncJsBytes` observability, and added the Headless Chrome benchmark `frontend/scripts/measure-load-perf.mjs` (`npm run bench:load-perf`).
  - Eliminated initial mount layout reflow in `App.vue`, lazy-loaded `ParticlesCanvas.vue`, extracted 7 inline platform SVGs from `PlatformGrid.vue`, disabled `__VUE_OPTIONS_API__`, and added a 3 s `pingInstalledExtension` TTL cache.
- **Public Documentation Calibration, 4-Surface RSI Playbook & Fail-Closed SSOT Check #10 (`#142`)**:
  - Calibrated public docs and UI copy against actual shipped behavior across Web, Web+Extension, SidePanel, and Agent CLI/MCP, codified `[L6]` 4-surface capability parity & historical premise-reversal review in `docs/RSI-PLAYBOOK.md`, and added `#fragment` anchor validation plus fail-closed Check #10 (`docs_facts_checked=100`, including bidirectional ghost `dokitool_*` tool detection and `MARKER` verification) in `scripts/check-ssot-consistency.py`.

## [0.1.5] - 2026-12-04

Unified `0.1.5` adaptive HLS lossless remuxing, Agent subtitle refresh parity, Web Tier-2 HLS honesty, CI determinism, and `yt-dlp/ejs` upstream watch release across the Go backend (`backend/internal/platform/x` DRM guard), Web SPA (`dokitool-web`, initial JS **`79.0 KB` gzip** `< 80 KB`), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes, Mediabunny isolated strictly to `assets/offscreen-*.js`), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Chrome MV3 Offscreen Adaptive HLS Lossless MP4 Remux & X DRM Guard (`#137`)**:
  - Unlocked whitelisted Pinterest (`v1.pinimg.com` MPEG-TS Master & split-audio `.cmfv` `EXT-X-BYTERANGE`) and X (`video.twimg.com` split-audio fMP4 `.m4s`) adaptive HLS VOD streams in the MV3 Offscreen sandbox via locked `mediabunny@1.65.2` with `copy: { mode: "forced", shiftTolerance: 0 }` and fail-closed `utilizedTracks`/`discardedTracks` verification — zero `<all_urls>`, zero whitelist expansion, and zero silent transcoding or audio drops.
  - Enforced zero-trust per-hop `guardedFetch` across master/media playlists, init/media segments, redirects, and RFC 8216 `AES-128` keys (blocking `SAMPLE-AES*`/non-`identity` DRM, blocking HTTPS→HTTP AES-128 key redirect downgrades on whitelisted `httpHosts`, stripping open-ended `Range: bytes=0-` on `.m3u8` manifests, validating `206 Content-Range` alignment & natural-EOF completeness, enforcing per-chunk `stallTimeoutMs` on streaming media segments, handling `EXT-X-SESSION-KEY`, and enforcing task-level 2,500-request / 8 GiB / 4 h budgets across all routes and retries).
  - Preserved `hlsOptions` across 403/410 `specRefresher` refreshes and added `DRMConfirmed` format filtering in `backend/internal/platform/x/formatter.go`.
- **Agent Subtitle 403/410 Semantic-Identity Auto-Refresh, CLI/MCP Bundle Parity & ASR-Only Audio Selection (`#136`)**:
  - Added bounded `1×` 403/410 subtitle auto-refresh in `tools/dokitool-agent/subtitles.py` with semantic track identity conservation (`language` + `track_kind`, resilient to regenerated upstream attachment IDs while failing closed against language drift, `manual`→`auto` downgrade, or ID reuse across tracks).
  - Aligned CLI `bundle --subtitle-kind` with MCP `dokitool_build_bundle`, invalidated parse cache cleanly on MCP subtitle 403 refresh, and optimized ASR-only bundles to prefer compact audio-only variants.
- **Web Non-Whitelisted Tier-2 HLS Pre-Action Honesty & Audio Attachment Scoping (`#135`)**:
  - Updated `ResultSection.vue` and `executionPlanner.ts` to disclose honestly when a Tier-2 HLS media host is outside the extension whitelist rather than implying extension download support, and unified per-item vs shared audio attachment scoping in `muxSpec.ts` and `ResultDetailsSidebar.vue`.
- **CI Timing-Flake Fixes & `make golden-tasks` Gate (`#134`)**:
  - Eliminated scheduling-sensitive test flakes in Go (`api`, `shresolver`) and frontend unit suites without weakening `-race` coverage, and added `make golden-tasks` (`verify-golden-tasks.mjs --profile strict-all`).
- **Upstream `yt-dlp/ejs` Release & Vendored SHA-256 Pin Monitoring (`#133`)**:
  - Extended `scripts/check-upstream-updates.py`, `scripts/bump-runtime-pins.py`, and `docs/UPSTREAM-WATCH.md` to track `yt-dlp/ejs` releases against `PinnedEJSVersion` and verify vendored EJS SHA-256 pins.

## [0.1.4] - 2026-12-03

Unified `0.1.4` reliability, pre-action delivery honesty, expiry auto-refresh parity, and cross-surface CDN policy governance release across the Go backend (zero production Go changes), Web SPA (`dokitool-web`), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Web Pre-Action Honesty, Locked HD Visibility, Subtitle Fallbacks & 403/SW Recovery (`#130`)**:
  - Split `capabilityHub.ts` into lightweight static `extensionRelease.ts` and strictly async `executionPlanner.ts` (enforced by `check-load-budget.mjs`), keeping Web initial JS at **`79.0 KB` gzip** (`< 80 KB` soft target).
  - Added upfront pre-action delivery honesty notices across single videos, galleries, LivePhotos, and mixed multi-video batches (disclosing Referer-protected, CORS manual-save, and HLS constraints before clicking download), inline locked ready DASH-mux quality preview in `ResultVariantPicker.vue`, subtitle CORS disclosure with safe `Copy` / `Open` fallbacks in `ResultSubtitlePanel.vue`, and `> 500 MiB` gallery ZIP handoff to the connected extension.
  - Closed Web 403/410 auto-refresh parity for LivePhoto `resource`/`pair`/`hls`/`segments` and YouTube/TikTok extension-assisted refresh (with zero server `/api/v1/resolve` calls on YouTube), persisted `workerInstance` pre-START in `downloads/streaming.ts` for truthful `ownerGone` recovery without relaxing OOM/clearability guards, included `stalled` tasks in batch cancel, and closed ~30 remaining Web EN i18n gaps.
- **Chrome MV3 Extension 403/410 Expiry Auto-Refresh Parity & SidePanel State Reliability (`#129`)**:
  - Unified 403/410 `MEDIA_URL_EXPIRED` tagging and bounded `1×` auto-refresh across `hls`, `segments`, `batch_zip`, `youtube_direct`, `youtube_mux`, and conservative native `chrome.downloads` `SERVER_FORBIDDEN` recovery via shared `tryAutoRefreshExpiredTask`, with YouTube/TikTok refresh routing through zero-cookie client helpers and fail-closed `youtube_mux` audio checks.
  - Added strict fail-closed identity verification for whole-archive `batch_zip` refresh (including missing/changed `content_id`, item/variant/delivery drift, host whitelist, and 500 MiB cap), upfront deferred multi-P ZIP guidance, serialized per-key SidePanel header toggles (`locale` / `theme` / `autoFollowTab`), `!builtItem?.spec` queue guard, and complete EN i18n coverage.
- **Cross-Surface CDN/Referer/G6 SSOT Policy Gate (`#131`)**:
  - Introduced declarative `scripts/cdn-host-policy.json` and Check #9 (`check_cross_surface_cdn_host_parity`) in `scripts/check-ssot-consistency.py` governing 40 pure media CDN suffixes, 5 exact media hosts, 13 canonical page-capable redirect hosts, and 28 cross-surface parity vectors across Web, Extension Guardrail G6 / DNR, and Agent CLI.
  - Closed the 7 missing pure media CDN suffixes + `ci.xiaohongshu.com` in Guardrail G6 (`taskHistoryStore.ts`), aligned Bilibili Akamai/subdomain matching across TypeScript and Python, and removed the unused `normalizeSplitMuxSpec` export.
- **Agent CLI & Stdio MCP Error Serialization (`#128`)**:
  - Fixed `DokiToolAPIError` serialization in `tools/dokitool-agent/downloader.py` via `exc.to_error_dict()` with secret redaction, preserved `retry_after_seconds`/`next_steps`/`next_step` and deduplicated per-item resolve/refresh warnings, and added regression tests covering 401 fast-abort and partial multi-item failures.

## [0.1.3] - 2026-12-02

Unified `0.1.3` user-experience, performance, bilingual i18n, and download-engine release across the Go backend, Web SPA (`dokitool-web`), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Web Performance, UX & Complete Bilingual Polish (`#121`, `#123`, `#124`, `#125`)**:
  - Reduced Web initial JS transfer from `97.3 KB` to **`78.8 KB` gzip** (`-18.9%`, well under the `80 KB` / `100 KB` budget) by lazily loading parse error guidance/i18n and splitting non-home icons out of the initial static bundle (`#125`).
  - Added Web `DownloadCard` honest remaining-time ETA (strictly gated on verified exact totals and active `downloading` phase, failing closed for legacy extensions omitting `totalIsExact`), batch **"Cancel all / 全部取消"** alongside **"Retry failed (N)"**, Web **"Open folder"** via extension bridge, and closed all remaining Web English i18n leaks including bidirectional `ZH ↔ EN` parse error switching (`#121`, `#124`, `#125`).
  - Fixed Vue scoped `:global(.dark)` truncation, opaque root scrollbar flicker, and theme/locale header drift with automated CSS/DOM regression guards (`#123`).
- **Chrome MV3 Extension SidePanel i18n, Muxing & Queue Controls (`#121`, `#122`, `#123`, `#124`, `#126`)**:
  - Added full SidePanel bilingual support (`auto` / `zh-CN` / `en`) with header `中 / EN` toggle (serialized latest-wins coalescing against rapid-click races), Settings 3-way language selector with live preview & cancel rollback, pure dynamic task-status/error/ETA translation preserving unknown upstream diagnostics verbatim, `0 B` Web bundle impact, and verified `320px`/`360px` zero-overflow narrow-panel layout (`#126`).
  - Added YouTube adaptive two-phase OPFS lossless muxing with automatic `< 2.2×` low-quota `1×` fallback and AV1 MP4 `moov/av1C` `configOBUs` sealing for macOS QuickTime/Finder/iOS compatibility (`#123`), DASH progress/quota fixes, streaming ZIP & optional Save-As (`showSaveFilePicker`), adaptive CDN routing (`#121`), quality variant folding with Mbps & honest preview-vs-download badges (`#122`), and atomic `CANCEL_ALL_ACTIVE_TASKS` / zero-flash theme persistence (`#124`).
- **Agent CLI & Stdio MCP (`#122`, `#123`, `#124`)**:
  - Hardened `media_bundle` atomic writes & cleanup (`#122`), added MCP `dokitool_build_bundle` tool & multimodal bundle improvements (`#123`, `#124`).

## [0.1.2] - 2026-12-02

Unified `0.1.2` feature, reliability, and verification release across the Go backend, Web SPA (`dokitool-web`), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Web & Chrome MV3 Extension Resilience (`#111`, `#113`, `#115`, `#118`)**:
  - Added lossless non-YouTube split MP4 muxing (e.g., Instagram/X/Bilibili video+audio pairs via `offscreen` OPFS + `Mediabunny`) and CORS-blocked gallery image save closure via the MV3 extension bridge (`#115`).
  - Added 403/410 CDN expiry recovery (`autoReparseCount=1` bounded auto-reparse + manual "刷新链接并重试" / "Refresh & retry" action) across Web and MV3 extension downloads, closing the SE-1 real MV3 Golden Task evaluator to **12/12 (100%)** (`#118`).
  - Completed `DownloadCard.vue` English i18n with zero CJK leaks in English UI states (`#118`), 16-platform brand/SEO/FAQ parity & EN/A11y polish (`#113`), and non-extension Web multi-P ZIP fallback guards (`#111`).
- **Agent CLI, Stdio MCP & Multimodal Raw-Material Ingestion (`#112`, `#113`, `#114`, `#117`, `#119`)**:
  - Added zero-dependency PEP 517 local/offline wheel packaging (`dokitool-agent`, zero `site-packages` top-level pollution), legacy MCP `initialize` protocol negotiation (`2024-11-05`–`2025-11-25`) with hosted `DOKITOOL_API_TOKEN` guard, high-density `inspect` digest, windowed/timestamped `subtitles`, and concurrent `triage` with fail-closed HTTP `401` queue cancellation (`#112`, `#119`).
  - Added single-parse bounded multi-item downloads (`--all-items` / `item_ids`), direct `file` standalone audio attachment downloads (`--attachment-id` / `attachment_id`), narrow Weibo Referer SSOT, and conditional proxy hints on SSL EOF / network disconnects (`#111`, `#113`, `#114`).
  - Added optional client-side multimodal raw-material bundle builder (`python -m dokitool_agent.media_bundle`, SE-2) with single-parse compact download, LivePhoto `pair` companion indexing & motion extraction, deferred multi-P `/api/resolve` compact selection & subtitle propagation, stratified local `ffmpeg` keyframes, `ffprobe` descriptors, and optional 16 kHz mono WAV ASR preparation (`#117`, `#119`).
- **Verification & Operations (`#111`, `#116`, `#118`)**:
  - Added the cross-surface SE-1 real Chrome MV3 Golden Task harness (`scripts/verify-golden-tasks.mjs`, `tests/golden-tasks/contract.json`), `ffprobe`/ISOBMFF MP4 track checks, and doc-link/SSOT gates (`#113`, `#116`).
  - Stabilized Go `-race` tests (`stats_test.go` & `generic_named_test.go`) to 3× consecutive zero-flake runs (`#118`).
  - Updated `ops/examples/snap.caddy` (`header >X-Content-Type-Options nosniff` and `header >Cache-Control "no-store"` in `handle @api`) to eliminate duplicate proxied API headers (`#111`; `caddy_config: true`, `shanghai_node_upgrade: "skip"`, zero changes to Patrol units or runtime pins).

## [0.1.1] - 2026-12-01

Unified `0.1.1` maintenance and capability release across the Go backend, Web SPA (`dokitool-web`), Chrome MV3 Extension (ID `ihamkldlkdibleacagiejklpfofapkpo`, zero permission-surface changes), and `tools/dokitool-agent` CLI & Stdio MCP server (keeping Unified Media API `schema_version: "1.0"` unchanged).

### Highlights
- **Multi-Surface UX & Error Guidance (`#106`)**: Unified structured `errorGuidance` and warning banners (including `DRM_MAYBE_PROTECTED`) across Web, Chrome MV3 Side Panel, and Agent CLI/MCP; added Agent split-mux (`video_track` + `audio_track`) support, Monitor/Patrol UX polish, and `ytengine` capability improvements.
- **Runtime Throughput & Cold-Load Performance (`#107`)**: Accelerated Go API hot paths, parallelized probes, added `fetch.Client` & `ytengine` DNS singleflight (`30s` TTL) and pooled keep-alive transport (`MaxResponseHeaderBytes` policy parity + accurate wire header accounting), optimized Web/MV3 cold-load chunk splitting (`84.3 KiB` initial JS <= `100 KiB` budget) and 50-item batch checklist responsiveness, and added Agent HTTP keep-alive connection pooling.
- **Security & Concurrency Hardening (`#107`, `#108`, `#109`)**:
  - **Shanghai Resolver (`shresolver`, Tokyo-side only)**: Strictly bounded two-phase post-receipt validation budgets (`ResolveOriginalTotalBudget=10s`, `ResolveWorkTotalBudget=11s`, `ResolveBilibiliTotalBudget=4.3s` with `1.0s`/`1.3s` Bilibili window) eliminating unbounded fast-receipt DNS stalls while preserving Douyin 4K and Bilibili DURL/DASH/CID late-receipt slow-mirror isolation; lowered `defaultValidatorDNSCacheTTL` from `10m` to `30s` with atomic `stillActive`-guarded singleflight/fallback fail-closed hardening.
  - **Platforms & CI**: Hardened Pinterest/TikTok integer/status bounds and `ytengine` empty-`vcodec` HLS audio classification; switched CI pinned Deno downloads to pre-write SHA-256 verification and expanded `gateway-isolation.yml` path coverage.
  - **Chrome MV3 Extension & Agent**: Hardened MV3 internal `MessageSender` validation to fail-closed (preserving zero `content_scripts`, zero Cookie, and frozen `hostWhitelist.ts`); hardened Agent `O_EXCL`/`O_NOFOLLOW` no-clobber writes, comprehensive Bearer token redaction, explicit `DOKITOOL_OWNER_TOKEN` fallback notice, Bilibili Referer matching, `#EXT-X-SESSION-KEY` fail-closed rejection, and `fetch_bytes` truncation checks.
- **Operations & Compatibility**: Zero changes to the Shanghai pull-worker execution plane (`server.go` / `pull_worker.go` / `cmd/shanghai-resolver/` `0 diff`; `shanghai_node_upgrade: "advisory"`, default `SKIP`), Caddy config, Patrol units, or `yt-dlp`/`deno` runtime pins.

## [0.1.0] - 2026-11-29

First formal `Latest` GitHub Release establishing a unified `0.1.0` product version across the repository release tag, Web SPA (`dokitool-web`), Chrome MV3 Extension, and `tools/dokitool-agent` CLI & Stdio MCP server (while keeping the Unified Media HTTP API wire contract strictly at `schema_version: "1.0"` and preserving the Chrome MV3 extension ID `ihamkldlkdibleacagiejklpfofapkpo`).

### Highlights
- **16 Core Platforms + Tier-2 Long-Tail Support**: Full Go backend parsing with Shanghai pull-worker acceleration for Douyin `2160p` 4K and Bilibili, shared `chrome131` browser-profile transport for Xiaohongshu, Pinterest, and X syndication, plus SoundCloud HLS-only audio support and Dailymotion Tier-B sentinel.
- **Chrome MV3 Native Side-Panel Extension (`v0.1.0`)**: Zero-userscript YouTube 4K60 & login-free Bilibili 1080P DASH lossless Mediabunny OPFS muxing, zero-cookie TikTok cooperative parsing (`tiktok_parse` -> `POST /api/tiktok/finalize`), zero-relay DNR direct downloads for TikTok/Weibo/Bilibili, pure-client VTT/SRT/bilingual subtitle export, and G6 sanitized persisted history.
- **Zero-Dependency Agent CLI & Stdio MCP (`v0.1.0`)**: Pure Python 3.9+ stdlib CLI and default read-only MCP server with concurrent Range chunked downloads, pure-stdlib VOD HLS downloads (`SafeHTTPFetcher` enforced), opt-in local `ffmpeg` remux, and zero-plaintext `verify-auth`.
- **Monitor Dashboard & Continuous Patrol Loop**: Read-only `/monitor` dashboard with Owner-only `/api/stats` & `/api/monitor/patrol` snapshots powered by low-frequency host `systemd` timer (`dokitool-patrol.timer`).
- **SLSA v1 Formal Release & Deployment Governance**:
  - Retired automated `build-*` pre-release generation on every `push` to `main`; formal `Latest` releases and on-demand prereleases are explicitly minted via `.github/workflows/release-build.yml` (`workflow_dispatch` strictly on `refs/heads/main`) with 5/5 SLSA v1 attestations and unified SSOT version verification.
  - Replaced public deployment Issues with deterministic SLSA-verified `release-manifest.json` deployment (`ops/release/deploy.sh --release <tag>`), automated change-surface planning (`scripts/release-change-surface.py`), fail-closed systemd drop-in precedence guarding, and production `ExecStart` / `SIGHUP` flag inheritance.
  - Added `.github/ISSUE_TEMPLATE/`, `.github/PULL_REQUEST_TEMPLATE.md`, `SECURITY.md`, and cleaned up Tier-B patrol sample policies.

### Upgrade Notes (Existing Unpacked `v4.7.0` Extension Users)
- Because the product version resets from historical internal `v4.7.0` to formal `v0.1.0` while keeping extension ID `ihamkldlkdibleacagiejklpfofapkpo`, previously loaded `v4.7.0` unpacked extensions will not trigger a SemVer upgrade badge automatically.
- Perform a one-time manual update by downloading `dokitool-chrome-extension.zip` from the `v0.1.0` Release (or `/helper/dokitool-chrome-extension.zip`), extracting it over your local extension directory, and clicking **Reload** in `chrome://extensions/`. (When using `stage2_browser.mjs --sync-local-extension`, remove the old `4.7.0` directory once before syncing `0.1.0`.)

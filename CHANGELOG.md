# Changelog

All notable user-facing and operational changes to **DokiTool** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses [Semantic Versioning](https://semver.org/) starting from the unified `v0.1.0` formal release baseline. Pre-`0.1.0` migration and engineering history is archived in [docs/HISTORY.md](docs/HISTORY.md).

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

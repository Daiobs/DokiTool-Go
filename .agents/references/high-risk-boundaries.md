# High-Risk Subsystem Guardrails (Shared Single Source of Truth)

> **Scope & Zero-Authorization Notice**: On-demand reference shared by both `dokitool-dev-delivery` and `dokitool-independent-review`. This document grants zero repository, GitHub, production, or signing permissions and complements `SECURITY.md` and `docs/PLATFORM-ARCHITECTURE.md`.

Consult these targeted invariants whenever reading, editing, or reviewing high-risk subsystems:

## 1. Anti-SSRF & Opt-In Proxy (`backend/internal/fetch/`, `tools/dokitool-agent/`)

- Never mock away the real HTTP or proxy transport handler in security tests; include at least one non-mocked integration or loopback test proving invalid, malformed, or OS-bypassed proxy configurations fail closed rather than silently falling back to unpinned direct sockets.
- Preserve protocol-level anti-SSRF (scheme `http`/`https`, no userinfo, no private/loopback/link-local/CGNAT/Fake-IP/metadata literals or internal host suffixes, standard ports `{80, 443}`, no `https -> http` downgrade, per-hop redirect re-validation) across both direct IP-pinned and opt-in HTTP proxy paths.
- Keep `tools/dokitool-agent/` strictly Python 3.9+ standard-library zero-dependency, honoring the AST import allowlists (including the narrower `ALLOWED_EXAMPLE_STDLIB` subset for shared modules) and redacting credentials from error causes and logs.

## 2. Admission, Channel Isolation & Observability (`backend/internal/api/`)

- Keep anonymous and authenticated request-body pre-read gates and concurrency pools physically isolated so anonymous slowloris or malformed traffic cannot starve authenticated keys.
- Charge per-key rate limits before and on pre-read rejection paths (`413`/`400`) so malformed or oversized cooperative payloads cannot bypass key quotas.
- Keep `FailureReason` attribution bound strictly to the actual returned outcome; never leak sideband state across fallback stages or singleflight waiters.
- Never count caller-scoped `4xx` input failures, malformed client finalize payloads, or negative-cache repeats as upstream platform outages, effective-SLA degradation, or circuit-breaker trips.

## 3. Chrome MV3 Extension & Download Core (`frontend/src/extension/`, `frontend/src/core/`, `frontend/src/downloads/`)

- When an extension freeze is active, verify `0 diff` across extension sources and transitive imports, and verify `node frontend/scripts/check-extension-release-baseline.mjs --mode ci` reports `status: "unchanged"`.
- Keep `host_permissions` minimal and explicit (zero `<all_urls>`, zero `content_scripts`, zero `cookies`/`scripting`/`debugger`), maintain physical separation between `CLIENT_PARSE_PAGE_HOST_PERMISSIONS` and media-download allowlists, enforce `credentials: "omit"` with `initiatorDomains`-scoped DNR rules, and sync pure media CDN suffixes with Guardrail G6 (`scripts/cdn-host-policy.json`).
- Never expose unmerged split video-only streams as complete direct downloads or exports.
- Keep the `frontend/src/extension/**` dependency graph strictly acyclic and never hand-edit `frontend/src/core/extensionReleaseBaseline.json` prior to an officially signed release.

## 4. Release Scripts & CI Workflows (`ops/release/`, `.github/workflows/`)

- Never `source` host environment files or echo secrets; preserve offline rollback compatibility across version and platform-count boundaries without self-locking.
- Preserve the Trusted Base Commit pattern in `.github/workflows/ci.yml` (`scripts/classify-ci-changes.py`) and ensure `repo-contracts` runs unconditionally on every PR.
- Validate every workflow edit with `scripts/check-workflows.py --require-pyyaml` (YAML duplicate-key check, `bash -n`, and embedded Python AST).

## 5. Auto-Execution Configuration Ban & Leak-Review Boundary

- **Prohibited Auto-Execution Surfaces (Fail-Closed Allowlist)**: `.agents/` is restricted strictly to `AGENTS.md` (at repo root), `.agents/references/*.md`, `.agents/skills/<name>/SKILL.md`, and `.agents/skills/<name>/references/*.md`. Without separate Maintainer authorization and independent security review, never introduce:
  - `.agents/hooks.json`, `.agents/mcp_config.json`, `.mcp.json`, `hooks.json`, `mcp_config.json`;
  - `sidecar.json` / `sidecars/**`, `workflows.json`, `workflow.json`;
  - Plugin/extension/registry manifests (`.antigravity-plugin/`, `.gemini-plugin/`, `.claude-plugin/`, `gemini-extension.json`, `plugins/`, `plugins.json`, `skills.json`, `rules.json`);
  - `.agents/rules/` (any `glob` or always-on rule file), `.agents/agents/*.md`, `.agents/skills/*/scripts/**`;
  - Auto-scanned alias directories (`.agent/`, `_agents/`, `_agent/`).
- **Full CI Is Not a Security Review**: Even when a PR triggers Full CI (`run_go=true`, `run_frontend=true`, `run_l2_e2e=true`), **Full CI routing cannot substitute for explicit Maintainer authorization and independent security review of any auto-execution configuration**.
- **Automated Regex vs Manual Leak Review**: `scripts/check-ssot-consistency.py` and `scripts/check-public-files.py` catch high-confidence structured patterns (home paths, local `file://` URIs, agent session paths, private-directory markers, local proxy ports, private keys, and high-confidence tokens), but regexes cannot detect every contextual leak (such as novel custom hostnames, obfuscated secrets, or unquoted private operational notes). Always perform a manual diff and PR-body sanity check before pushing or posting on GitHub.

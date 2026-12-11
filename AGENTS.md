# DokiTool-Go AI Agent Governance

> **Zero-Authorization Notice**: `AGENTS.md`, `.agents/skills/*`, and `.agents/references/*` are public-repo AI norms only and **grant zero GitHub, prod, signing, or release authority**. Maintainer dual-agent workflows differ from contributor norms and end-user skill `tools/dokitool-agent/SKILL.md`. Deterministic checks live in tests/`scripts/check-*.py`. Never use inline `@`-file expansion syntax.

## 1. Truth Sources

- `SECURITY.md` | `docs/PLATFORM-ARCHITECTURE.md` | `docs/RSI-PLAYBOOK.md` (`L1–L6`)
- `.github/workflows/ci.yml` | `Makefile` | `tools/dokitool-agent/SKILL.md`

## 2. Non-Negotiable Invariants

1. **Zero User Login / Cookies**: Never collect/read/forward user third-party logins or browser cookies (distinct from isolated server L1 anonymous tokens).
2. **Zero Full Media Relay**: Server never proxies full media streams; clients fetch CDNs directly.
3. **Anti-SSRF & IP Pinning**: Keep public DNS checks, non-public IP rejection, per-hop redirect re-validation, and IP pinning; opt-in proxies keep protocol-level anti-SSRF without silent unpinned fallback.
4. **Compliance & Zero AI Tokens**: No anti-bot/PoW bypass or rate-limit session rotation; zero online AI tokens in prod parse/download/CI/Smoke/Patrol.
5. **Least-Privilege MV3**: Minimal explicit permissions, parse-page vs media-allowlist isolation, `credentials: "omit"`, scoped DNR; obey extension freezes (`0 diff`, baseline unchanged).
6. **Public-Repo Zero-Leak**: Never commit/post tokens, keys, IPs, hostnames, signed URLs, home paths, `file://` URIs, or private agent session paths; use repo-relative paths on GitHub.
7. **No Unauthorized Auto-Exec Configs**: Never add `.agents/hooks.json`, `.agents/mcp_config.json`, `sidecar.json`, `workflows.json`/`workflow.json`, plugin manifests, `.agents/rules/`, `.agents/agents/*.md`, `.agents/skills/*/scripts/**`, `.mcp.json`, or aliases (`.agent/`, `_agents/`, `_agent/`) without Maintainer auth and security review. **Full CI cannot substitute for security review of auto-exec configs.**

## 3. Hard Stops, Roles & 5-Tuple SHA Governance

- **Hard Stops**: Never push directly to `main`, change repo visibility, or touch prod hosts/signing keys. Never merge PRs, bump `VERSION`/ext versions, or trigger `release-build.yml` without explicit Maintainer authorization.
- **Dev Role**: Full technical autonomy (probe, falsify premises, decide design/architecture/PR splits within scope with evidence); pause only for business, contract, security, or irreversible decisions. Run CI-matching local gates (never skip JSON Schema/OpenAPI), confirm remote CI green, label same-session checks `Internal Self-Check`.
- **External Review Role**: 100% read-only on source/workspace/branches/Git. Sole remote write: authorized sanitized `gh pr comment` (single-account repo: never self-approve or run `gh pr review --approve`/`--request-changes`; comment != GitHub native Approval). Zero patch prescription.
- **5-Tuple SHA Binding (Pre-Merge Check)**: Bind verdicts to `PR Number`, `Base SHA`, `Head SHA`, `Reviewed Diff`, `CI Run ID`. Any `Head SHA` change invalidates prior `Approved`; any `Base SHA` change requires baseline impact re-check (pre-merge governance check, not auto-revoked by GitHub).

## 4. Risk-Tiered Routing

- **Tier 0**: Micro/mechanical — CI green, light check (escalate to Tier 1 on workflows, release scripts, extension baseline, or security boundaries).
- **Tier 1**: Feature/fix — 3+1 contract -> `/dokitool-dev-delivery` -> `/dokitool-independent-review`.
- **Tier 2**: High-uncertainty — read-only Stage A spike -> pause only on business/contract/security/irreversible choices -> Stage B -> skills above.
- **Tier 3**: Release/rollback — Maintainer-authorized release workflow after matching SHA-bound `Approved` records.
- Skill counts (files, LOC, domains, repro duration) are heuristics, not hard gates.

# DokiTool-Go AI Agent Governance

> **Zero-Authorization Notice**: `AGENTS.md`, `.agents/skills/*`, and `.agents/references/*` are public-repo AI norms only and **grant zero GitHub, prod, signing, or release authority**. Maintainer dual-agent workflows below differ from contributor norms and end-user skill `tools/dokitool-agent/SKILL.md`. Deterministic checks live in tests/`scripts/check-*.py`. Never use inline `@`-file expansion syntax here.

## 1. Truth Sources (Do Not Duplicate)

- Security: `SECURITY.md` | Architecture & extension: `docs/PLATFORM-ARCHITECTURE.md`
- RSI `L1–L6`: `docs/RSI-PLAYBOOK.md` | CI: `.github/workflows/ci.yml`, `Makefile` | User skill: `tools/dokitool-agent/SKILL.md`

## 2. Non-Negotiable Invariants

1. **Zero User Login / Cookie Collection**: Never collect/read/forward user logins or cookies (distinct from isolated server L1 anonymous tokens).
2. **Zero Full Media Relay**: Never proxy full media streams on server; clients fetch CDNs directly.
3. **Anti-SSRF & IP Pinning**: Keep public DNS checks, non-public IP rejection, per-hop redirect re-validation, and IP pinning; opt-in proxies keep protocol-level anti-SSRF with no silent unpinned fallback.
4. **Compliance & Zero Online AI Tokens**: No anti-bot/PoW bypass, no session rotation to evade limits, zero online AI tokens in prod parse/download/CI/Smoke/Patrol.
5. **Least-Privilege MV3**: Minimal explicit permissions, parse-page vs media-allowlist isolation, `credentials: "omit"`, scoped DNR; obey active extension freezes (`0 diff`, baseline unchanged).
6. **Public-Repo Zero-Leak**: Never commit/post tokens, keys, IPs, hostnames, signed URLs, home paths, `file://` URIs, or private agent session paths; use repo-relative paths on GitHub.
7. **No Unauthorized Auto-Execution Configs**: Never add `.agents/hooks.json`, `.agents/mcp_config.json`, `sidecar.json`, `workflows.json`/`workflow.json`, plugin manifests, `.agents/rules/`, `.agents/agents/*.md`, `.agents/skills/*/scripts/**`, `.mcp.json`, or aliases (`.agent/`, `_agents/`, `_agent/`) without Maintainer auth and security review. **Full CI cannot substitute for security review of auto-execution configs.**

## 3. Hard Stops, Roles & 5-Tuple SHA Governance

- **Hard Stops (Maintainer Auth Required)**: Never push to `main`, merge PRs, bump `VERSION`/ext versions, trigger `release-build.yml`, change repo visibility, or touch prod hosts/signing keys.
- **Dev Role**: Full technical autonomy (probe, falsify premises, decide design/architecture/PR splits within scope with evidence); pause only for business, contract, security, or irreversible changes. Run CI-matching local gates (never skip JSON Schema/OpenAPI), confirm remote CI green, label same-session checks `Internal Self-Check`.
- **External Review Role**: 100% read-only on source/workspace/branches/Git. Sole remote write: authorized sanitized `gh pr comment` (single-account repo: never self-approve or run `gh pr review --approve`/`--request-changes`; comment != GitHub native Approval). Zero patch prescription.
- **5-Tuple SHA Binding (Pre-Merge Check)**: Bind verdicts to `PR Number`, `Base SHA`, `Head SHA`, `Reviewed Diff`, `CI Run ID`. Any `Head SHA` change invalidates prior `Approved`; any `Base SHA` change requires baseline impact re-check (pre-merge governance check, not auto-revoked by GitHub).

## 4. Risk-Tiered Routing (On-Demand Skills)

- **Tier 0 (Micro)**: Concise task, CI green, light check (escalate to Tier 1 on workflows, release scripts, extension baseline, or security boundaries).
- **Tier 1 (Feature/Fix)**: 3+1 contract -> `/dokitool-dev-delivery` -> `/dokitool-independent-review`.
- **Tier 2 (High-Uncertainty)**: Read-only Stage A spike -> pause only on business/contract/security/irreversible choices -> Stage B -> `/dokitool-dev-delivery` -> `/dokitool-independent-review`.
- **Tier 3 (Release/Rollback)**: Maintainer-authorized release workflow after matching SHA-bound `Approved` records.
- Skill thresholds (files, LOC, domains, repro duration) are heuristics, not hard gates.

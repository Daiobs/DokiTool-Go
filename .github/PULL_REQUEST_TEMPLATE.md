## Summary

- What changed and why?
- Related issue(s): `#...` (if applicable)

## Scope & Impact

- [ ] Backend Go (`backend/`)
- [ ] Shanghai pull resolver (`backend/cmd/shanghai-resolver/` or `backend/internal/shresolver/` worker/server)
- [ ] Frontend Web SPA / Chrome MV3 Extension (`frontend/`)
- [ ] Agent CLI / Stdio MCP (`tools/dokitool-agent/`)
- [ ] Ops / CI / Docs (`ops/`, `scripts/`, `docs/`, `.github/`)

## Mandatory Engineering & Security Checklist

- [ ] **API & Gateway Sync**: If any `/api/*` route was added/changed, updated `ops/examples/snap.caddy` (`@api` allowlist) and `docs/openapi.json` (`python3 -B scripts/check-openapi.py --require-jsonschema`).
- [ ] **Product Security Guardrails**: Zero user cookies/login, zero server media relay, anti-SSRF / IP pinning preserved, MV3 least-privilege permissions & host-whitelist isolation intact.
- [ ] **Douyin & Shanghai Protection**: Protected `api.amemv.com` + Shanghai optimal path; `backend/cmd/shanghai-resolver/` compatibility verified (or `0 diff`).
- [ ] **Version & Runtime SSOT**: `python3 -B scripts/check-ssot-consistency.py`, `python3 -B scripts/check-upstream-updates.py --check-local-pins`, and `python3 -B scripts/check-supply-chain.py --offline` pass.
- [ ] **Public Hygiene & Zero-Leak**: `python3 -B scripts/check-public-files.py --staged` passes; PR description and diff contain zero tokens, IPs, hostnames, signed media URLs, or local machine paths.
- [ ] **Pre-PR Failure-Lineage Self-Critique (`L1`–`L5`)**: High-risk diffs (concurrency, persistence, rollback/ops, security boundaries, cross-layer contracts) traced against [docs/RSI-PLAYBOOK.md](docs/RSI-PLAYBOOK.md) before requesting review.

## Verification Evidence

- Commands executed and results (`make test`, `make check`, `npm run build && npm run check:load-budget`, etc.):
  - `...`

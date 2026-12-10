---
name: dokitool-dev-delivery
description: >-
  Structured autonomous RSI research, empirical probing, implementation, anti-self-deception
  verification, and delivery receipt workflow for DokiTool-Go development tasks (Tier 1 & Tier 2).
  Use when implementing features, bug fixes, empirical spikes, or responding to code review findings.
---

# DokiTool-Go Autonomous Development & Delivery Workflow

> **Zero-Authorization & Role Scope**: This skill documents maintainer development procedures inside `DokiTool-Go` and grants zero GitHub, production, signing, or release authority. It is separate from the end-user CLI/MCP consumer skill (`tools/dokitool-agent/SKILL.md`).

On-demand references:
- Task contracts & receipt checklist: [references/task-contracts.md](references/task-contracts.md)
- Shared high-risk subsystem guardrails (single source of truth): [../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md)

## Step 1: Classify Tier & Challenge Premises First

1. Verify current `origin/main` SHA, active release baseline, and protected/frozen paths before editing code.
2. Classify the task (`Tier 0` / `Tier 1` / `Tier 2A Spike` / `Tier 2B Implementation`).
3. **Anti-Anchoring Duty & Decision Boundary**:
   - Treat `Invariants & Verification Questions` as hypotheses to verify or falsify, not prescribed patch recipes.
   - Within approved business goals and `AGENTS.md` redlines, exercise full technical autonomy over architecture, trade-offs, implementation design, and PR splitting — recording counterfactual evidence for any pivot.
   - Pause with a concise Decision Card (options + trade-offs) **only** when a finding requires changing business goals, external API/schema contracts, security boundaries, or irreversible operational/release decisions.

## Step 2: Mandatory Read-Only Empirical Spike (Tier 2A)

Before editing production code on high-uncertainty tasks (new platforms, upstream WAF/TLS behavior, proxy/SSRF boundaries, or cross-layer concurrency):
1. Run bounded read-only probes in an isolated temporary directory and clean up all temporary files and child processes in `finally`.
2. Tag every finding with its evidence level: `Live Observation`, `Code Proven`, `Deterministic Repro`, or `Insufficient Evidence`.
3. Record falsified assumptions clearly; escalate to Maintainer only if a business, contract, security, or irreversible choice needs sign-off before implementation.

## Step 3: Scoped Design, High-Risk Guardrails & Cohesive PRs

1. Whenever touching `backend/internal/api/`, `backend/internal/fetch/`, `frontend/src/extension/`, `frontend/src/core/`, `frontend/src/downloads/`, `ops/release/`, `tools/dokitool-agent/`, `.github/workflows/`, or `.agents/`, read [../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md) before finalizing design.
2. Group cohesive changes serving one objective into a clean, reviewable PR without artificial micro-splitting.
3. **PR Radius Heuristic (Guidance, Not a Mechanical Gate)**: As a rule of thumb, if a task spans `>= 3` independent fault domains or grows past roughly `25` files or `2,500` non-test LOC, evaluate splitting into zero-overlap PRs along clean rollback boundaries — use engineering judgment rather than treating counts as hard limits.
4. Low-risk same-module opportunistic fixes are encouraged when explicitly itemized in the delivery receipt; never cross into frozen or protected paths without authorization.

## Step 4: Anti-Self-Deception Pre-PR Audit (Mandatory Before Pushing)

Before pushing or requesting review, apply `docs/RSI-PLAYBOOK.md` (`L1–L6`) plus four targeted checks:
1. **Mock Honesty**: For security, proxy, concurrency, CSS cascade, or Service Worker changes, include at least one regression test exercising the real critical layer without mocking it away.
2. **Baseline Counterfactual Check**: Whenever changing default behavior, routing, or fallback policy, verify representative existing healthy scenarios against the previous release baseline to confirm zero negative regression.
3. **Clone / Sibling Scan**: After fixing a regex, sanitizer, parser, or error-classification defect, search the repository for sibling copies or cross-language mirrors (Go / TypeScript / Python / Bash) and remediate them together.
4. **Production Deployment Reality Check**: Trace behavior under real production flags (gateway headers, systemd env files, frozen extension baseline, pinned `yt-dlp`/Deno output, and public-repo zero-leak hygiene).

## Step 5: Mandatory Local Gates & Remote CI

1. Run all applicable local checks matching `.github/workflows/ci.yml` and `Makefile` (including `scripts/check-public-files.py --staged`, `scripts/check-ssot-consistency.py`, `scripts/check-supply-chain.py --offline`, `scripts/check-workflows.py --require-pyyaml`, `scripts/test-unified-schema.py`, `scripts/check-openapi.py --require-jsonschema`, and `check-extension-release-baseline.mjs` where relevant). Never silently skip JSON Schema or OpenAPI checks.
2. Push to a feature branch, open or update the PR with strictly repo-relative, zero-leak text, and wait for **all remote GitHub Actions CI checks to pass (`SUCCESS`)**.
3. Perform a manual diff and PR-body leak check (automated regexes do not catch every contextual secret or private note).
4. Any same-session subagent pre-audit must be labeled strictly `Internal Self-Check`, never presented as external independent review.

## Step 6: Delivery Receipt & 5-Tuple SHA Discipline

1. Deliver a structured receipt following [references/task-contracts.md](references/task-contracts.md), including `PR Number`, branch, `Base SHA`, `Head SHA`, `CI Run ID`s, falsification/pivot evidence, answers to `Q1..Qn`, local gate output, protected-path `0 diff` proof, and residual risks.
2. **Post-Approval Governance Check**: **Any `Head SHA` change** after an external `Approved` verdict invalidates that prior verdict and requires incremental external re-review (and any `Base SHA` change requires re-checking baseline impact). Because GitHub does not automatically revoke archived conversation comments, enforce this as a **mandatory pre-merge governance check** — never ask the Maintainer to skip re-review.
3. Stop after remote CI turns green; respect every Hard Stop in `AGENTS.md` (never self-merge, bump `VERSION` unilaterally, or trigger releases without explicit authorization).

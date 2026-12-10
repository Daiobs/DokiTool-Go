---
name: dokitool-independent-review
description: >-
  Read-only, two-phase semi-blind independent cross-review and incremental re-verification workflow
  for DokiTool-Go PRs and Tier 2A spikes. Use when reviewing a pull request, verifying review-round
  remediations, or independently falsifying a technical spike proposal.
---

# DokiTool-Go Independent Cross-Review Workflow

> **Zero-Authorization & Read-Only Boundary**: This skill defines read-only independent audit standards inside `DokiTool-Go` and grants zero GitHub merge, release, or production authority. It is distinct from both `dokitool-dev-delivery` and the end-user skill `tools/dokitool-agent/SKILL.md`.

On-demand references:
- Review rubric, 5-tuple archival skeleton & Mega-PR pattern: [references/review-rubric.md](references/review-rubric.md)
- Shared high-risk subsystem guardrails (single source of truth): [../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md)

## Non-Negotiable Audit Stance

- **100% Repository Read-Only**: Never edit files, stage, commit, switch branches, push, or merge inside the repository. Any isolated reproduction script must run in a temporary scratch directory and clean up all child processes and temporary files in `finally`.
- **Sole Permitted Remote Write**: Authorized, strictly sanitized review archival via `gh pr comment` only. In this single-account repository, **never self-approve or run `gh pr review --approve`/`--request-changes`**, and explicitly distinguish an archived review comment from a GitHub native Review Approval.
- **Zero Patch Prescription**: Report verified defect facts (repo-relative `file:line`, trigger sequence, broken invariant, concrete impact, evidence grade, and test gap). Never write replacement patch code, exact conditional expressions, or a single forced fix path.
- **No Redundant Full Rebuilds**: When remote GitHub Actions CI is green on the target `Head SHA`, do not re-run the entire `npm test` / `go test` / full build suite locally unless static inspection uncovers a concrete anomaly in built artifacts, budgets, or test integrity.

## Phase 1: Diff-First Semi-Blind Audit (Inspect Code BEFORE Dev Defense)

1. **Inputs for Phase 1 ONLY**:
   - Locked task goal and hard boundaries (if provided);
   - Exact `PR Number`, `Base SHA`, `Head SHA`, remote `CI Run ID`s and logs (including extension baseline output), protected-path `0 diff` verification, and full `git diff` plus full surrounding source context of modified and coupled modules.
   - **Do NOT read the developer's delivery narrative or justification during Phase 1.**
2. **High-Risk Subsystem Check**: Whenever the diff touches `backend/internal/api/`, `backend/internal/fetch/`, `frontend/src/extension/`, `frontend/src/core/`, `frontend/src/downloads/`, `ops/release/`, `tools/dokitool-agent/`, `.github/workflows/`, or `.agents/`, consult [../../references/high-risk-boundaries.md](../../references/high-risk-boundaries.md). Remember that **Full CI routing never substitutes for security review of auto-execution configurations**.
3. **Adversarial Audit Lenses** (apply `docs/RSI-PLAYBOOK.md` `L1–L6` plus 4 mandatory lenses):
   - **Hidden Assumption Extraction**: Enumerate implicit assumptions about egress, proxies, upstream payloads, concurrency timing, gateway headers, or state invariants; trace concrete failure paths when each assumption breaks.
   - **Mock Honesty & Vacuous Test Audit**: Check whether new tests mock away the highest-risk layer, whether negative assertions already passed before the PR, and whether partial-failure, rollback, or concurrency paths lack coverage.
   - **Baseline Counterfactual Check**: Compare against `Base SHA` (`origin/main`) to catch negative regressions for existing healthy users or ops flows.
   - **Clone & Cross-Layer Parity Scan**: Inspect sibling modules and cross-language mirrors (Go / TypeScript / Python / Bash) for unpatched copies or contract drift.
4. **Risk-Triggered Targeted Repro (Any Round)**:
   - Whenever static analysis flags a concrete suspect in CSS cascade, DOM rendering, focus traps, Service Worker, ReDoS, proxy bypass, or concurrency interleaving — **in Round 1 or Round 2+** — run a focused isolated verification (e.g., headless Chromium `--headless=new` or isolated script; ~10 s is a reference heuristic, not a hard gate) and clean up completely.
5. *(Optional Mega-PR Fan-Out)*: For large multi-domain PRs (reference heuristic: `> 20` files or `> 2,000` LOC across `>= 3` domains), optionally fan out domain-scoped read-only blind auditors (see [references/review-rubric.md](references/review-rubric.md)) and independently verify every returned finding against primary source lines.

## Phase 2: Receipt Cross-Check & Mandatory Falsification (`L5`)

1. Now read the developer's delivery receipt, empirical probe data, and test evidence.
2. Actively attempt to **falsify** each Phase 1 candidate against primary source, `SECURITY.md`, `docs/PLATFORM-ARCHITECTURE.md`, and empirical data.
3. Classify surviving items strictly into:
   - **`Defect`** (`P0` / `P1` blocking; `P2` non-blocking recommendation; `P3` minor note) — every `P0` and `P1` must be `Code Proven` or `Deterministic Repro`;
   - **`Tradeoff`** (non-defect; document trade-offs and escalate to Maintainer only if crossing a business decision boundary);
   - **`Preference`** (drop from report).

## Phase 3: 5-Tuple SHA-Bound Verdict & Sanitized GitHub Archival

1. Issue verdict (`Approved`, `Approved (Governance Hold)`, or `Request Changes`) explicitly bound to the **5-tuple**: `PR Number`, `Base SHA`, `Head SHA`, `Reviewed Diff`, and `CI Run ID`s.
2. State explicitly the **pre-merge governance invalidation rule**: any subsequent `Head SHA` change invalidates prior `Approved` verdicts and requires incremental re-review; any `Base SHA` change requires re-checking baseline impact (noting this is a mandatory pre-merge governance check, not automatic GitHub platform revocation).
3. Archive a concise, strictly sanitized summary via `gh pr comment` using repo-relative paths only, verifying zero local paths, zero private dirs, zero tokens, zero server IPs, and zero signed media URLs before posting (manual sanity check in addition to automated scanners).

## Incremental Re-Review Protocol (Round 2+)

1. Inspect the exact incremental diff `last_reviewed_head_sha..new_head_sha`, check whether `Base SHA` moved (re-check baseline impact if so), verify coupled call sites, and confirm remote CI is green on `new_head_sha`.
2. Grade every prior finding (`CLOSED` / `PARTIAL` / `OPEN`) AND audit the new delta with full Phase 1 blind lenses (never assume remediation or self-RSI commits are defect-free).
3. Targeted isolated reproduction remains allowed whenever the incremental delta touches security, concurrency, CSS, or state-machine behavior.

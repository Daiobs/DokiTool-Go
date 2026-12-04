# DokiTool Dual-Loop RSI Playbook

> **Boundary**: Development-time AI reasoning and empirical experiments are encouraged; production parsing, downloading, CI, Smoke, Canary, and Patrol MUST remain **zero online AI tokens**, with zero autonomous merges, zero unapproved Releases, and zero production mutations without explicit author authorization.

## 1. Dual-Loop Architecture

DokiTool evolves via two lightweight, empirically gated loops instead of heavy agent meta-frameworks:

1. **Inner Loop (Project Quality & Velocity)**: Start from real evidence (Patrol/Smoke/CI signals, test wall-clock bottlenecks, or reproducible bugs) -> design a minimal, bounded fix -> measure Before/After metrics -> keep only verified gains and codify deterministic checks as automated tests or code gates.
2. **Outer Loop (Agent & Workflow Capability Inheritance)**: Distill recurring Round-2 review failures into compact critique invariants -> empirically validate any prompt/workflow change on held-out historical diffs (requiring both higher recall and low false-positive noise) -> graduate deterministic patterns into code gates whenever possible.

## 2. Open-Source RSI Method Selection Matrix (Evidence-Gated)

| Method | Adopted Elements | Rejected / Deferred Elements | Empirical Basis in DokiTool |
| --- | --- | --- | --- |
| **GEPA** (*Reflective Prompt Evolution*, ICLR 2026) | Reflective natural-language trace distillation over historical Round-2 fix commits; **Pareto selection** jointly optimizing defect recall and false-positive restraint. | Heavy automated prompt-search infrastructure or multi-thousand-rollout loops. | Blind time-split replay (distilled from PRs `#84–#97`, tested unseen on `#98/#100/#103/#104`): **+14.7 pp** historical defect recall (`79.4% -> 94.1%`), **-20%** finding volume, **-7.0 pp** FP rate (`12.0% -> 5.0%`), at ~230 extra prompt tokens (proves retrospective recall gain; future first-pass PR approval rate remains to be observed). |
| **Autoresearch** (Karpathy, 2026) | Fixed-budget **keep-or-revert ratchet** on single objective metrics (`go test -race` wall clock, pass stability, zero invariant loss, and release change-surface restraint). | Unattended overnight autonomous commit loops without author review. | Applied to `backend/internal/shresolver` (Tokyo-side `client.go`/`pull_broker.go` only, keeping all Shanghai-required worker/server files 0-diff so `shanghai_node_upgrade=advisory` / default `SKIP`): compressed `-race` suite from `63.65s` to `34.43s` and full 32-package `go test -race ./...` to `49.07s` with zero production default changes. |
| **Darwin Gödel Machine (DGM)** (Sakana AI, 2025) | Empirical validation before promoting agent/workflow changes; explicit ledger of accepted vs falsified hypotheses so rejected paths are not repeated. | Self-rewriting agent codebases or branching populations of autonomous agents. | Single-maintainer repo benefits more from deterministic harness gates + a compact failure-lineage ledger than multi-agent population search. |

## 3. Pre-PR Failure-Lineage Adversarial Self-Critique Protocol (`L1`–`L6`)

Before opening or updating a high-risk PR (concurrency, persistence/resume, ops/rollback, security/SSRF boundaries, cross-layer contracts), trace the diff against these 6 invariants distilled from real DokiTool review history:

1. **`[L1]` Lifecycle, Cleanup & State-Transition Atomicity**
   - Trace every abnormal, interrupted, or partial-failure path (non-happy error return, sibling cancellation, crash/SIGKILL mid-write, unguarded command under `set -e` inside a live-state switch or recovery block).
   - Verify cleanup always runs, verified checkpoints are never overwritten with unverified state, and partial failures never leave half-switched live state.
2. **`[L2]` Fail-Closed Security, Subprocess, Symlink & Resource Bounds**
   - Trace adversary-controlled or malformed inputs (URLs, redirects, headers, paths, symlinks/`O_NOFOLLOW`, manifests, subprocess args/env, concurrent byte/size budgets).
   - Verify every invalid, missing, or oversized input fails closed without silent fallback, SSRF/downgrade bypass, or unbounded RAM/disk consumption.
3. **`[L3]` Status / Compatibility / Silent-Pass Misclassification**
   - Trace every HTTP status branch (`200` vs `206` vs `3xx` vs `401/403/404/429` vs `5xx`), optional/missing field, and legacy-compatibility fallback.
   - Verify that an error, unverified endpoint (`404`), or omitted integrity hash cannot silently report as `PASS` or `OK`.
4. **`[L4]` Cross-Layer Contract, CLI & Exit-Code Parity**
   - Verify CLI flag forms (`--flag val` vs `--flag=val` vs empty value), exit-code vs JSON schema contracts, UTF-8 byte vs character limits, and rolling-compatibility optional fields across Go / TypeScript / Python / Bash.
5. **`[L5]` Mandatory Falsification Gate (Precision Control)**
   - Attempt to **falsify** every candidate finding against the diff and documented architecture boundaries (e.g., offline-capable rollback, validator-less CDN compatibility, opt-in proxy trust boundary).
   - Retain only defects backed by an exact file, symbol/line, and concrete trigger sequence that breaks a real invariant; drop stylistic nits and speculative warnings.
6. **`[L6]` Four-Surface Capability Parity & Historical Premise-Reversal Review**
   - Whenever a PR introduces or unlocks a new download/parse/subtitle/delivery capability (or retires a legacy path), explicitly audit **all four user surfaces** — **Pure Web SPA**, **Web + Connected Extension (`WEB_EXT_*` bridge)**, **Extension SidePanel Native (`Offscreen`)**, and **Agent CLI & Stdio MCP** — verifying that every gap is an intentional security/technical boundary rather than silent drift.
   - Whenever a PR removes an underlying blocker that previously justified rejecting a cross-surface feature (for example, unlocking `Offscreen` adaptive HLS removed the v0.1.4 premise against Web→Extension HLS delegation), explicitly re-evaluate and record whether the historical rejection premise has inverted.

## 4. Failure-Lineage Graduation Ledger (Critique -> Permanent Code Gate)

Whenever a critique pattern becomes deterministically testable, graduate it from human/agent review into an automated repository gate:

| Lineage Class | Representative Historical Traces | Permanent Code Gate / Regression Anchor | Remaining Critique Focus |
| --- | --- | --- | --- |
| `L1` Atomicity & Cleanup | PR `#89` abort listener leak; PR `#91` sibling cancel; PR `#98` cursor-before-write; PR `#103` unhashed checkpoint overwrite; PR `#104` unguarded `touch` / `restore_previous_release`; PR `#134` timing flakes | `scripts/tests/test_release_scripts.py`, `tools/dokitool-agent/tests/test_chunked_and_hls.py`, `backend/internal/fetch/browser_transport_test.go`, `make golden-tasks` (`scripts/verify-golden-tasks.mjs`) | New stateful switches, shell recovery traps, crash-between-steps ordering |
| `L2` Fail-Closed Boundaries | PR `#90` `urllib` handler registration; PR `#95` DNS cache resurrection; PR `#97` `O_NOFOLLOW`; PR `#100` empty-stdin fail-closed; PR `#101` fail-closed `check-openapi.py`; PR `#137` adaptive HLS key downgrade & task budget | `scripts/tests/test_harness_parity.py`, `scripts/tests/test_release_change_surface.py`, `scripts/check-public-files.py`, `scripts/check-supply-chain.py`, `frontend/tests/extension-security.test.mjs` | Novel protocol parsers, subprocess boundaries, concurrent budget sharing |
| `L3` Silent-Pass Attribution | PR `#84` shortlink `5xx` mapping; PR `#96` Canary fallback severity; PR `#98` `verify-auth` 404 silent-PASS; PR `#135` Tier-2 HLS pre-action honesty; PR `#136` subtitle identity drift | `scripts/prod-smoke/test_smoke.py`, `scripts/tests/test_upstream_canary.py`, `tools/dokitool-agent/tests/test_chunked_and_hls.py`, `tools/dokitool-agent/tests/test_agent.py` | New compatibility fallbacks and degraded-vs-pass UX states |
| `L4` Cross-Layer Parity | PR `#89` OpenAPI rolling optionality; PR `#97` Go/Python UTF-8 byte cap; PR `#100` `rollback.sh --release=` dead branch; PR `#101` Makefile/CI drift; PR `#131` G6/DNR host parity; PR `#139`–`#141` Web-Ext bridge contract, zero-cycle architecture & dual-tier load budget | `scripts/check-ssot-consistency.py` (including Check #9 `cdn-host-policy.json` & fail-closed Check #10 docs-fact/anchor parity), `scripts/check-openapi.py --require-jsonschema`, `backend/cmd/genstatstypes -check`, `frontend/scripts/check-architecture-boundaries.mjs` (zero-cycle DFS over `src/extension/**/*.{ts,js}` static relative imports), `frontend/scripts/check-load-budget.mjs` + `measure-load-perf.mjs` (synthetic client-side `Parse->Result` render baseline) | New CLI flags, cross-language DTO enums, 4-surface capability parity & historical premise reversals |

## 5. PR Granularity & Maintenance Hygiene

- Group cohesive items serving one phase goal into a single reviewable, verifiable PR instead of fragmenting into micro-PRs.
- Keep this playbook concise; add an entry only when backed by real failure evidence or an empirical experiment, and prune rules once fully automated by code gates.

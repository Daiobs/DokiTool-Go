# Task Contracts & Delivery Receipt Reference

Do not duplicate `AGENTS.md` invariants in task contracts; capture only task-specific deltas.

## 1. Tier 2A Read-Only Spike Brief

- **Baseline**: `origin/main@<SHA>` (`vX.Y.Z`)
- **Objective**: 1–2 sentences framing the feasibility or architecture question without presupposing the outcome.
- **Questions to Falsify**: Numbered list of concrete empirical questions.
- **Hard Boundaries**: 100% repo read-only; temp scratch cleanup in `finally`; no prod/key access; no anti-bot bypass.
- **Required Output**: Evidence table (`Live Observation` | `Code Proven` | `Deterministic Repro` | `Insufficient Evidence`), falsified assumptions, and — only when business/contract/security/irreversible sign-off is needed — a concise Maintainer Decision Card (`<= 3` options with trade-offs).

## 2. Tier 1 / Tier 2B Incremental 3+1 Task Contract

1. **Goal & Locked Decisions**: Outcome-oriented goal (`1–3` bullets, no prescribed symbol/file patch recipes) plus Maintainer-locked business decisions.
2. **Delta Gates & Non-Goals**: Task-specific constraints beyond `AGENTS.md`, explicit non-goals, and escalation stop triggers.
3. **Invariants & Verification Questions**: Compatibility/safety invariants plus numbered `Q1..Qn` covering baseline counterfactual checks, real-layer (non-mock) behavior, and cross-layer parity.
4. **Closure Evidence**: Answers to `Q1..Qn` with evidence grades and test pointers, anti-self-deception 4-check attestation, local + remote CI green, and protected-path `0 diff`.

## 3. Delivery Receipt Checklist

- **5-Tuple Identifiers**: `PR Number` & URL, branch, `Base SHA` (`origin/main`), exact `Head SHA`, and remote GitHub Actions `CI Run ID`s (`SUCCESS`);
- **Autonomous RSI Decisions & Falsification**: Premises falsified or design pivots chosen (with counterfactual evidence);
- **Verification Matrix**: Table answering each contract `Q1..Qn` (verdict + evidence grade + repo-relative `path#L..` or test);
- **Scope & Protected Paths**: Explicit list of any same-module opportunistic fixes plus `0 diff` confirmation for every frozen/protected path;
- **Audit Hygiene**: Local gate outputs, manual zero-leak confirmation, and any same-session audit strictly labeled `Internal Self-Check`;
- **Residual Risks & Next Step**: Known limitations, deferred items, and any explicit Maintainer decisions needed before merge.

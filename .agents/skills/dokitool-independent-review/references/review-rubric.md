# Independent Cross-Review Rubric & Archival Standard

## 1. Verdict & Finding Taxonomy

- **Verdicts** (strictly bound to the reviewed 5-tuple):
  - `Approved`: `0 P0` and `0 P1` blocking defects.
  - `Approved (Governance Hold)`: `0 P0` and `0 P1` in code, but an external release, sequencing, or host precondition remains pending.
  - `Request Changes`: `>= 1` blocking `P0` or `P1` defect; requires remediation and incremental re-review.
- **Categories**:
  - `Defect`:
    - `P0`: Security, anti-SSRF, credential, permission, unauthorized auto-execution, or release-trust-chain break.
    - `P1`: Functional break, silent degradation, concurrency amplification, `502` contract violation, rollback self-lock, or core baseline regression.
    - `P2`: Non-blocking edge defect, UX gap, or test hardening recommendation.
    - `P3`: Minor non-blocking note.
  - `Tradeoff`: Intentional engineering trade-off (non-defect; flag to Maintainer only if crossing a business decision boundary).
  - `Preference`: Personal style preference (omit from report).
- **Evidence Grades**:
  - `Deterministic Repro`: Reproducible isolated script, unit test, or headless browser output.
  - `Code Proven`: Exact repo-relative `file:line` with verified reachable call path and broken invariant.
  - `Unverified Risk`: Allowed for `P2` or residual risks only; never block a PR (`P0`/`P1`) on speculation.

## 2. 5-Tuple SHA Binding & Single-Account Archival Rules

- **Mandatory 5-Tuple**: Every review verdict and archived comment must record:
  1. `PR Number`
  2. `Base SHA` (`origin/main` target base at review time)
  3. `Head SHA` (exact reviewed commit SHA)
  4. `Reviewed Diff` (e.g., `base..head` for Round 1, or `prev_head..new_head` for Round 2+)
  5. `CI Run ID`s (remote GitHub Actions runs verified `SUCCESS` on `Head SHA`)
- **Governance Invalidation Rule**: Any change to `Head SHA` invalidates prior `Approved` verdicts and requires incremental re-review; any change to `Base SHA` requires re-checking baseline impact before merge. Because GitHub does not automatically revoke conversation comments, Maintainer and Development agents must enforce this as a **mandatory pre-merge governance check**.
- **Single-Account GitHub Note**: In a single-account repository, use `gh pr comment` for sanitized review archival; **never run `gh pr review --approve` or `--request-changes`**, and explicitly record that an archived conversation comment is distinct from a GitHub native Review Approval.

## 3. Sanitized GitHub PR Comment Skeleton

- **Header**: Round #, `PR Number`, `Base SHA`, `Head SHA`, `Reviewed Diff`, Verdict, `P0/P1/P2` counts, Remote `CI Run ID`s, and explicit note distinguishing archived comment from GitHub native Review Approval;
- **Verified Clean Boundaries**: Protected-path `0 diff`, extension baseline status, unauthorized auto-exec check, and manual + automated zero-leak check;
- **Blocking Findings (`P0`/`P1`)**: Finding ID, `repo/relative/path#L..`, trigger path, broken invariant and impact, evidence grade, and test gap (**zero replacement patch code**);
- **Non-Blocking (`P2`) & `Tradeoff` Notes**;
- **Remediation Matrix (Round 2+)**: Per-item `CLOSED` / `PARTIAL` / `OPEN`;
- **Residual Risks & 5-Tuple Pre-Merge Governance Clause**.

## 4. Optional Mega-PR Parallel Blind-Review Pattern

As a reference heuristic (not a mechanical hard threshold), when a PR spans roughly `> 20` files or `> 2,000` LOC across `>= 3` independent domains:
- Fan out up to 3 read-only domain-scoped blind auditors in parallel during Phase 1 (for example: Security/Transport/Admission, Platform/Frontend/Extension Parity, and Test Mock Honesty & Concurrency) — none receive the developer's narrative;
- Primary reviewer independently verifies every returned candidate against primary source lines before entering Phase 2 falsification against the delivery receipt.

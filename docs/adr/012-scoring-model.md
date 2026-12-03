# ADR-012: Deterministic Integer Scoring Model and Advisory Adjustments

Status: Accepted  
Date: 2026-12-03

## Context

The Challenge Auto-Grader evaluates untrusted candidate submissions in isolated Docker sandboxes and produces a structured `HarnessReport` alongside runner `findings`. The scoring layer must turn those signals into an explainable, reproducible score that:

- Remains accurate and fair while `quality` and `documentation` analysis are deferred to Phase 10.
- Distinguishes candidate-caused failures (such as failing tests or missing entrypoints) from infrastructure or harness failures.
- Handles occasional transient server/network flakiness inside the sandbox without allowing unbounded retries.
- Supports human reviewer overrides with a complete, tamper-evident audit trail.

See [docs/scoring.md](../scoring.md) for the full scoring formulas, configuration schema, and worked examples.

## Decision

1. **Re-weight over measured categories instead of scoring unmeasured ones as zero:** While `quality` and `documentation` are unmeasured (`status: 'not_measured'`, `score: null`), `partial` is set to `true` (when their weights are `> 0`) and `total` is computed by re-normalizing only over the measured categories (`functional`, `checklist`, `hygiene`).
2. **Use integer level points for functional tests (`required: 2`, `recommended: 1` by default):** Each test contributes `levelPoints[level]` to `possible` and earns those points only when `status === 'passed'` (`failed`, `error`, and `skipped` earn `0`).
3. **Separate candidate-caused from environment-caused outcomes:** `classifyRunnerResult` treats non-null reports and null reports with `missing_entry` as scorable, while `runner_error`, `runner_timeout`, `harness_timeout`, `harness_failed`, and `no_report` without `missing_entry` end the run without creating a `results` row.
4. **Allow one re-run for flaky failure codes and select the better attempt:** If the first attempt is scorable with a report and at least one failed/errored test has a code in `FLAKY_CODES` (`timeout`, `connection_error`, `no_server`, `budget_exceeded`), the worker runs the runner one more time on the same read-only workspace, stores both attempts in `runner_output` (V2), and selects the attempt with the higher functional score (ties keep the first).
5. **Implement the scorer as a pure integer-hundredths function:** `scoreRun` and `effectiveScore` have no I/O, no clocks, and no randomness, performing all arithmetic in integer hundredths (`BigInt`) with half-up rounding to 2 decimal places.
6. **Keep reviewer adjustments append-only with atomic audit logging:** Adjustments are appended via `POST /results/:resultId/adjustments` (capped at 50 per result under a `SELECT ... FOR UPDATE` row lock) with no update or delete endpoints, and each insert writes an `audit_log` row (`action: 'score.adjustment.create'`, `target: resultId`) in the same database transaction.
7. **Treat all stored scores as advisory:** Both automated and effective scores (`advisory: true` in `GET /results/:resultId`) are decision-support signals for human reviewers, never an automatic pass/fail gate.

## Alternatives considered

- **Scoring unmeasured categories as `0`:** Rejected because a perfect submission under default weights would be capped at `75` instead of `100`, making automated totals misleading to reviewers.
- **Floating-point arithmetic with `Math.round`:** Rejected because IEEE 754 binary floating-point representation introduces rounding drift (e.g., `1.005 * 100 < 100.5`) and makes cross-run determinism harder to guarantee.
- **Mutable adjustment rows (`PATCH`/`DELETE`) or overwriting `score_total`:** Rejected because mutating historical adjustments weakens auditability; append-only deltas preserve both the automated `score_total` and the full adjustment history.
- **Retrying more than once or retrying all failures:** Rejected because deterministic failures (such as `status_mismatch`) waste sandbox capacity, and more than two attempts per job would lengthen worker tail latency.

## Consequences

### Good

- A perfect submission scores `100` today while `partial: true` and `unmeasured: ['quality', 'documentation']` make the incomplete coverage explicit.
- Pure integer-hundredths math guarantees identical outputs across repeated runs and shuffled test/finding arrays.
- Infrastructure and harness outages never pollute candidate `results` rows.
- Every reviewer adjustment is traceable via `score_adjustments` and `audit_log`.

### Costs and risks

- **Scores will shift in Phase 10:** When `quality` and `documentation` become measured, existing `scoringVersion: 1` results will differ from newly graded submissions; `scoringVersion` tracks which model produced each breakdown.
- **Better-of-two favors slightly flaky servers:** A server that intermittently fails with a `FLAKY_CODES` error gets a second chance and keeps the higher functional score, which is slightly more forgiving than a single-shot run.
- **Level points are a judgment call:** Weighting `required` at `2` and `recommended` at `1` is a convention rather than an objective constant; challenges can override it via `config.scoring.levelPoints`.
- **No editing of adjustments:** Mistakes in an adjustment note or delta cannot be edited or deleted—a reviewer must append a compensating adjustment.

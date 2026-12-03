# Scoring Model

Every scorable grading run produces an explainable score breakdown in `results.score_breakdown` and an automated total in `results.score_total`. The scoring engine (`@grader/scoring`) is a pure, deterministic function using integer-hundredths arithmetic (`BigInt`) and half-up rounding to 2 decimal places.

## Categories and Default Weights

Challenge scoring is divided into five categories whose configured weights must sum to **100.00**:

| Category        | Default Weight | Status       | What It Measures                                                   |
| --------------- | -------------- | ------------ | ------------------------------------------------------------------ |
| `functional`    | `50`           | Measured     | Weighted pass rate across harness tests (`required`/`recommended`) |
| `quality`       | `20`           | Not measured | Deferred to a later phase (`score: null`, `not_measured_yet`)      |
| `checklist`     | `15`           | Measured     | Fraction of requirement references with all required tests passing |
| `hygiene`       | `10`           | Measured     | Repository cleanliness penalties from runner findings              |
| `documentation` | `5`            | Not measured | Deferred to a later phase (`score: null`, `not_measured_yet`)      |

## Category Formulas

### Functional

Each test in the harness report is assigned points by level (`DEFAULT_SCORING_CONFIG.levelPoints`):

- `required`: **2** points (integer `1..10`)
- `recommended`: **1** point (integer `0..10`)

For each test, `earned = points` when `status === 'passed'`, and `0` otherwise (`failed`, `error`, and `skipped` tests all contribute to `possible` but earn `0`).

$$\text{functional} = \text{roundHalfUp}\left(\frac{\text{earned}}{\text{possible}} \times 100,\; 2\right)$$

If `report === null` or `possible === 0`, the functional score is `0` with note `no_tests`.

### Checklist

Tests are grouped by their `requirement` reference (for example, `README-2`).

- A requirement reference is counted only if it has **at least one `required` test**. References with only `recommended` tests are excluded.
- A counted reference is **satisfied** when **all** of its `required` tests have `status === 'passed'`.

$$\text{checklist} = \text{roundHalfUp}\left(\frac{\text{satisfiedCount}}{\text{countedReferences}} \times 100,\; 2\right)$$

If no requirement references have `required` tests, the checklist score is `0` with note `no_requirements`.

### Hygiene

Hygiene starts at **100** and subtracts configured penalties (`DEFAULT_SCORING_CONFIG.penalties`) for runner findings:

- `committed_node_modules`: subtracts `committedNodeModules` (**30** by default).
- `extra_dependency`: subtracts `min(extraDependencyEach * itemCount, extraDependencyMax)` (**15** per item, capped at **45** by default; `itemCount` is at least `1` when the finding is present).
- All other finding codes (such as `missing_entry`, `wrong_port`, `server_exited_early`) subtract `0` and are recorded in `categories.hygiene.notes`.

The hygiene score is floored at **0**.

## Partial Scoring and Re-Weighting

`quality` and `documentation` are not measured yet (`status: 'not_measured'`, `score: null`, `effectiveWeight: 0`, `contribution: 0`, note `not_measured_yet`).

- `partial` is `true` whenever at least one unmeasured category has configured `weight > 0`, and `unmeasured` lists those categories.
- Only measured categories participate in the total. Each measured category's effective weight is re-normalized over the sum of measured weights (`measuredWeightSum`), computed in integer hundredths:

$$\text{effectiveWeight}_i = \text{roundHalfUp}\left(\frac{\text{weight}_i}{\text{measuredWeightSum}} \times 100,\; 2\right)$$

With the default weights (`50 + 15 + 10 = 75` measured):

- `functional`: $50 / 75 \times 100 = 66.67$
- `checklist`: $15 / 75 \times 100 = 20$
- `hygiene`: $10 / 75 \times 100 = 13.33$

The overall total is computed directly from the exact weighted sum in integer hundredths (`sum(weight_i * score_i) / measuredWeightSum`), rounded half-up to 2 decimals and clamped to `0..100` (so a perfect run always totals `100`). If `measuredWeightSum === 0`, `total` is `0` with top-level note `no_measured_weight`.

## Scorability Classification

Before scoring, `classifyRunnerResult` determines whether a runner result is candidate-caused (scorable) or an environment/harness failure (unscorable):

| Condition (in precedence order)           | Scorable | Outcome / Reason                           |
| ----------------------------------------- | -------- | ------------------------------------------ |
| `outcome === 'error'`                     | No       | `error` (`unscorable_runner_error`)        |
| `outcome === 'timed_out'`                 | No       | `timed_out` (`unscorable_runner_timeout`)  |
| Finding `harness_timeout`                 | No       | `timed_out` (`unscorable_harness_timeout`) |
| Finding `harness_failed`                  | No       | `error` (`unscorable_harness_failed`)      |
| `report !== null`                         | Yes      | Scored (even if `serverReady === false`)   |
| `report === null` with `missing_entry`    | Yes      | Scored (`0` functional/checklist)          |
| `report === null` without `missing_entry` | No       | `error` (`unscorable_no_report`)           |

Unscorable runs do **not** create a `results` row, because infrastructure or harness failures must not be recorded as a candidate's grade.

## Flaky Re-Run Policy

After the first runner attempt, the worker runs the runner **at most one more time** on the same read-only workspace if and only if:

1. The first attempt is scorable with a non-null `report`, **and**
2. At least one test with `status === 'failed'` or `status === 'error'` has a `code` in `FLAKY_CODES`: `timeout`, `connection_error`, `no_server`, or `budget_exceeded`.

Both attempts are stored in `grading_runs.runner_output` (schema V2). The worker selects the attempt with the higher `functional` score (ties keep the first attempt). Deterministic failures such as `status_mismatch` or fully passing runs are never re-run, and the runner is never called more than twice per job.

## Challenge Configuration Overrides

A challenge may define `config.scoring` to override weights, level points, or penalties:

- If `config.scoring` is absent (`undefined`), `DEFAULT_SCORING_CONFIG` is used.
- If `config.scoring` is present, it is validated strictly with `ScoringConfigSchema` (`version: 1`, weights `0..100` with at most 2 decimals summing to exactly `100.00` in hundredths, `levelPoints.required` in `1..10`, `levelPoints.recommended` in `0..10`, integer penalties in `0..100`, no unknown keys).
- Validation **fails closed**: an invalid `config.scoring` never falls back to defaults. The run ends with `error` (`invalid_scoring_config`), no `results` row is created, and only `challengeId` is logged.

## Reviewer Adjustments and Advisory Status

- Stored scores are **advisory** (`advisory: true` in `GET /results/:resultId`) to support human review and are not an automatic pass/fail gate.
- Reviewers and admins can append adjustments via `POST /results/:resultId/adjustments` (`delta` in `-100..100`, non-zero, at most 2 decimals; trimmed `note` of `1..1000` characters).
- Adjustments are **append-only** (no edit or delete routes exist) and capped at **50** per result, serialized under a row lock (`SELECT ... FOR UPDATE`) on the parent `results` row.
- Each adjustment is written atomically in one transaction with an `audit_log` entry (`action: 'score.adjustment.create'`, `target: resultId`).
- Effective score is computed in integer hundredths as:

$$\text{effectiveScore} = \text{clamp}\left(\text{automatedScore} + \sum \text{deltas},\; 0,\; 100\right)$$

## Worked Examples (`node-crud`)

The `node-crud` harness defines 22 tests across 5 requirements (`README-2` through `README-6`): 15 `required` tests (2 points each = 30) and 7 `recommended` tests (1 point each = 7), for 37 possible functional points.

### 1. `reference` Fixture (All 22 Tests Passing, No Findings)

```scoring-example
{
  "fixture": "reference",
  "testsPassed": 22,
  "testsTotal": 22,
  "functional": {
    "earnedPoints": 37,
    "possiblePoints": 37,
    "score": 100,
    "effectiveWeight": 66.67,
    "contribution": 66.67
  },
  "checklist": {
    "satisfiedCount": 5,
    "unsatisfiedCount": 0,
    "score": 100,
    "effectiveWeight": 20,
    "contribution": 20
  },
  "hygiene": {
    "score": 100,
    "effectiveWeight": 13.33,
    "contribution": 13.33
  },
  "total": 100
}
```

### 2. `no-validation` Mutant (Fails 4 Required `README-3` Validation Tests, No Findings)

`no-validation` fails `validation-missing-name`, `validation-age-not-number`, `validation-hobbies-not-array`, and `validation-hobbies-not-strings` (all `required` under `README-3`). It earns `37 - 8 = 29` of `37` functional points, satisfies 4 of 5 requirements (`README-3` is unsatisfied), and keeps `100` in hygiene:

```scoring-example
{
  "fixture": "no-validation",
  "testsPassed": 18,
  "testsTotal": 22,
  "functional": {
    "earnedPoints": 29,
    "possiblePoints": 37,
    "score": 78.38,
    "effectiveWeight": 66.67,
    "contribution": 52.25
  },
  "checklist": {
    "satisfiedCount": 4,
    "unsatisfiedCount": 1,
    "score": 80,
    "effectiveWeight": 20,
    "contribution": 16
  },
  "hygiene": {
    "score": 100,
    "effectiveWeight": 13.33,
    "contribution": 13.33
  },
  "total": 81.59
}
```

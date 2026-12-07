# ADR-006: Advisory Scoring and Human Override

Status: Accepted

## Context

Automated tests and static checks cannot capture every nuance of engineering judgment, and edge cases in candidate solutions or infrastructure can warrant manual review. Treating an automated number as an unquestionable pass/fail gate risks unfair rejections.

## Decision

Treat all automated scores (`score_total`, `score_breakdown`) as **advisory** decision-support signals (`advisory: true` in API responses). Provide human reviewers with append-only score adjustments (`POST /results/:resultId/adjustments`) that compute `effectiveScore` and record every change in `audit_log`.

## Consequences

- Reviewers always see the breakdown behind a score and can adjust it with a mandatory rationale note without mutating historical automated results.
- Requires reviewer authentication (`admin` or `reviewer` role) and dashboard workflows rather than fully hands-off rejection.

## Deferred Alternatives

- **Automated pass/fail gating on numeric threshold:** Rejected to uphold fairness and prevent automated false negatives from rejecting qualified candidates.
- **In-place score editing:** Rejected because overwriting `results.score_total` destroys auditability.

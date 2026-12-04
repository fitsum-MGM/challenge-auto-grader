# Pull Request Feedback

`@grader/feedback` renders privacy-safe GitHub commit statuses and pull request comments from stored grading results, and `apps/worker` synchronizes them to GitHub asynchronously via the `feedback` queue.

See [docs/github-setup.md](./github-setup.md) for GitHub App permissions and setup, [docs/data-model.md](./data-model.md) for the tracking tables, and [ADR-013](./adr/013-pr-feedback.md) for the design rationale.

## Feedback modes

Each challenge can configure its feedback mode in `challenges.config.feedback` (`off`, `status_only`, `summary`, or `detailed`). When `config.feedback` is omitted, it defaults to `summary`.

All commit statuses use the fixed context `grader/auto-review`. All pull request comments begin with the fixed HTML marker `<!-- grader-feedback:v1 -->`.

The `feedback-example` blocks below are generated directly from `renderFeedback` and verified against the renderer in `packages/feedback/src/docs.test.ts` using a sample completed run (2 of 3 required checks passed, 1 of 2 recommended checks passed, and an `extra_dependency` hygiene finding).

### `off`

Posts neither a commit status nor a pull request comment.

```feedback-example
{
  "mode": "off",
  "phase": "completed",
  "status": null,
  "comment": null
}
```

### `status_only`

Posts only the `grader/auto-review` commit status (`pending`, `success`, or `error`) and never creates or updates a pull request comment.

```feedback-example
{
  "mode": "status_only",
  "phase": "completed",
  "status": {
    "state": "success",
    "description": "Automated review completed"
  },
  "comment": null
}
```

### `summary` (default)

Posts the commit status and, once evaluation reaches a terminal phase (`completed` or `not_evaluated`), posts or updates a single pull request comment containing only check counts and fixed hygiene note sentences. No test IDs or numeric scores are included.

```feedback-example
{
  "mode": "summary",
  "phase": "completed",
  "status": {
    "state": "success",
    "description": "Automated review completed"
  },
  "comment": "<!-- grader-feedback:v1 -->\n**Automated review**\n\nThis submission was evaluated automatically. Results are advisory only, and a reviewer will look at them.\n\n| Checks |\n| --- |\n| Required checks: 2 of 3 |\n| Recommended checks: 1 of 2 |\n\n**Notes**\n- Additional dependencies were detected beyond the challenge baseline."
}
```

### `detailed`

Posts the same commit status and summary comment as `summary`, plus a capped (`<= 4000` characters) list of validated test IDs marked `PASS` or `FAIL`.

```feedback-example
{
  "mode": "detailed",
  "phase": "completed",
  "status": {
    "state": "success",
    "description": "Automated review completed"
  },
  "comment": "<!-- grader-feedback:v1 -->\n**Automated review**\n\nThis submission was evaluated automatically. Results are advisory only, and a reviewer will look at them.\n\n| Checks |\n| --- |\n| Required checks: 2 of 3 |\n| Recommended checks: 1 of 2 |\n\n**Notes**\n- Additional dependencies were detected beyond the challenge baseline.\n\nThe check list below is provided for information only.\n- PASS `req-health`\n- PASS `req-create`\n- FAIL `req-delete`\n- PASS `rec-sort`\n- FAIL `rec-filter`"
}
```

### Non-completed phases (`running` and `not_evaluated`)

While a submission is `running`, all active modes (`status_only`, `summary`, `detailed`) post a `pending` commit status and no comment (`comment: null`):

```feedback-example
{
  "mode": "summary",
  "phase": "running",
  "status": {
    "state": "pending",
    "description": "Automated review in progress"
  },
  "comment": null
}
```

When a submission cannot be evaluated (`error`, `timed_out`, `failed`, or `completed` without a valid `score_breakdown`), active modes post an `error` commit status, and `summary`/`detailed` post a fixed follow-up comment:

```feedback-example
{
  "mode": "summary",
  "phase": "not_evaluated",
  "status": {
    "state": "error",
    "description": "Automated review could not be completed; a reviewer will follow up"
  },
  "comment": "<!-- grader-feedback:v1 -->\n**Automated review**\n\nThis submission could not be evaluated automatically. A reviewer will follow up."
}
```

## What is never posted and why

`@grader/feedback` builds every status and comment exclusively from fixed templates, validated integer check counts, fixed hygiene note strings, and (in `detailed` mode) validated test IDs (`/^[a-z0-9-]{1,64}$/`). A final output self-check rejects any output violating these rules before anything leaves the package:

- **Numeric total or category scores:** Automated scores are advisory inputs for human reviewers (see [docs/scoring.md](./scoring.md)). Omitting numbers prevents treating the PR comment as an automated pass/fail score and avoids encouraging score-gaming.
- **Hidden test names in `summary` mode:** `summary` exposes only `Required checks: X of Y` and `Recommended checks: X of Y` so candidates cannot inspect a checklist of internal test IDs by default.
- **Usernames and `@` mentions:** Candidate GitHub handles and `@` characters are excluded so feedback never triggers unintended GitHub notifications or leaks account identifiers in templated text.
- **Package names and untrusted repository strings:** Raw `stdout`, `stderr`, file paths, and `package.json` dependency names from untrusted repositories are never interpolated into GitHub output.
- **Links (`http`, `www.`), `#` references, and HTML:** URLs, `#` issue/PR cross-references, and `<` / `>` angle brackets (outside the fixed leading `<!-- grader-feedback:v1 -->` marker) are blocked to prevent HTML injection, phishing links, and spurious cross-repository references.

## Why commit status is never `failure`

Commit statuses use only `pending`, `success`, and `error`:

- `pending`: automated review is in progress.
- `success`: automated review completed (regardless of how many checks passed or failed).
- `error`: automated review could not be completed; a human reviewer will follow up.

The status is never set to `failure` because automated grading is advisory only. Setting `failure` would signal an automated rejection and could block merges under branch protection rules before a human reviewer evaluates the submission.

## One comment per pull request and the newest-commit rule

Instead of posting a new comment for every pushed commit, the worker maintains **at most one comment per `(challenge_id, pr_number)`**, tracked in the `pr_comments` table and edited in place via `PATCH /repos/{owner}/{repo}/issues/comments/{commentId}`. This keeps pull request threads readable when candidates push multiple commits.

When multiple commits are pushed in quick succession, an older submission's feedback job may execute or retry after a newer commit has already been recorded. Before creating or updating the PR comment, the worker checks that the job's `submission_id` is still the newest submission for `(challenge_id, pr_number)` (ordered by `created_at DESC, id DESC`). Older submissions still update their own commit status on their own `commit_sha`, but never overwrite the PR comment with stale results.

## How synchronization works

1. **Sync from current database state:** A job on the `feedback` BullMQ queue (`sync-feedback`) carries only `{ submissionId }`, never pre-rendered text. When processed, the worker queries PostgreSQL for the submission's current `status`, its latest grading run's `result.score_breakdown`, and the challenge's `config.feedback`.
   - `queued` -> skipped (nothing posted yet).
   - `running` -> phase `running`.
   - `completed` with valid `score_breakdown` -> phase `completed`.
   - `error`, `timed_out`, `failed`, or `completed` without a valid `score_breakdown` -> phase `not_evaluated`.
2. **Monotonic commit status rule:** `submission_statuses` stores the last state (`pending`, `success`, or `error`) posted for each `submission_id`. Once a final state (`success` or `error`) is recorded, an out-of-order `running` (`pending`) job will never downgrade it back to `pending`. Before calling GitHub, the worker also re-checks the submission status in PostgreSQL to reduce race windows.
3. **Tracking tables:**
   - `submission_statuses` (`submission_id`, `state`, `posted_at`): prevents duplicate or backward status updates.
   - `pr_comments` (`id`, `challenge_id`, `pr_number`, `comment_id`, `updated_at`, unique on `(challenge_id, pr_number)`): records the single comment ID per PR. In-process per-PR locking plus the database unique constraint prevent duplicate comments under concurrency. If the comment was manually deleted on GitHub (`404 not_found` on `PATCH`), the worker creates a fresh comment and updates `comment_id` in `pr_comments`.
4. **Retries and non-retryable errors:**
   - BullMQ retries transient failures (`network`, `timeout`, `server_error`, `rate_limited`) up to 5 attempts with exponential backoff (`10000 ms` base). When GitHub returns `rate_limited` with `retryAfterSeconds`, the worker delays the job explicitly via `moveToDelayed` until that window elapses.
   - Non-retryable `GithubApiError` kinds (`permission_denied`, `unauthorized`, `not_found` on a commit status, `validation_failed`, `invalid_response`) are logged with `kind` and `challengeId` and return `skipped` immediately without retrying.

## Configuration

### Global worker switch

Feedback synchronization is controlled globally by environment variables in `apps/worker`:

- `GITHUB_FEEDBACK_ENABLED`: `'true'` or `'false'` (default `'false'`). When `'false'`, the worker does not enqueue or process feedback jobs and does not require GitHub App credentials for feedback.
- `FEEDBACK_CONCURRENCY`: integer `1..8` (default `2`). Controls how many `sync-feedback` jobs the worker processes concurrently.
- `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`: required when `GITHUB_FEEDBACK_ENABLED=true`.

### Per-challenge mode

Set `config.feedback` on a row in `challenges` (`jsonb`):

```json
{
  "feedback": {
    "mode": "summary"
  }
}
```

Valid modes are `off`, `status_only`, `summary` (default when `config.feedback` is omitted), and `detailed`. If `config.feedback` fails strict schema validation, the worker logs a warning (`invalid_feedback_config`) and skips feedback for that challenge without failing grading.

## Privacy trade-off of `detailed` mode

Enabling `detailed` mode lists every test ID (`PASS` / `FAIL`) in the PR comment. While helpful for debugging, it reveals the names of hidden tests and allows candidates to iterate or tune their code specifically against those checks across repeated pushes.

Every webhook push is still bounded by the per-candidate rolling submission limit (`SUBMISSION_LIMIT_PER_HOUR`, default `20` submissions per hour across all challenges), which limits brute-force iteration. Use `summary` or `status_only` for challenges where test details must remain private.

## Known limits

- **Best-effort delivery:** Feedback runs in its own queue (`feedback`) isolated from grading (`grading`). GitHub outages, rate limits, or configuration errors never block or fail grading runs, and feedback is not guaranteed to appear instantaneously.
- **No automatic re-post after missing permissions:** If the GitHub App lacks `Commit statuses` or `Pull requests` write permissions (`403 permission_denied`), the job is skipped permanently without retries. After granting and accepting the permissions on the installation, previously skipped submissions are not automatically re-queued.
- **Public visibility on public repositories:** Commit statuses and PR comments posted to a public GitHub repository are visible to anyone who can view that repository, not only the candidate.

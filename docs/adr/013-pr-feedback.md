# ADR-013: Privacy-Safe Pull Request Feedback and Asynchronous Sync

Status: Accepted  
Date: 2026-12-04

## Context

Once the worker evaluates a candidate submission in the sandbox and stores a `ScoreResult`, candidates and reviewers benefit from seeing evaluation progress and completion directly on the GitHub pull request. However, posting automated output back to GitHub introduces several risks:

- Revealing numeric scores or hidden test IDs by default can turn an advisory evaluation into a score-gaming loop.
- Interpolating untrusted repository strings, candidate usernames, or runner logs into GitHub comments risks HTML/Markdown injection, unwanted `@` mentions, and leaking sensitive details.
- Treating GitHub status checks as pass/fail gates conflicts with the requirement that automated scores remain strictly advisory for human reviewers.
- GitHub API outages, rate limits, or missing installation permissions must never fail or delay sandbox grading.

See [docs/feedback.md](../feedback.md) for mode examples and sync behavior, [docs/github-setup.md](../github-setup.md) for App setup, and [docs/data-model.md](../data-model.md) for tracking tables.

## Decision

1. **Keep public output conservative and template-only:** `@grader/feedback` renders statuses and comments exclusively from fixed templates, integer check counts, fixed hygiene note sentences, and (only when explicitly enabled in `detailed` mode) validated test IDs (`/^[a-z0-9-]{1,64}$/`). Numeric total and category scores are never posted. A final output self-check rejects `@`, `#`, URLs, angle brackets outside `<!-- grader-feedback:v1 -->`, unvalidated backticks, and any numeric total score match.
2. **Never post a `'failure'` commit status:** `grader/auto-review` uses only `'pending'` (in progress), `'success'` (automated review completed), and `'error'` (could not be evaluated; a reviewer will follow up).
3. **Synchronize from stored database state instead of posting queue payloads:** Jobs on the `feedback` queue carry only `{ submissionId }`. The worker reads the latest `submissions` status, `results.score_breakdown`, and `challenges.config.feedback` from PostgreSQL, maps the state, and enforces a monotonic rule via `submission_statuses` so out-of-order `running` jobs never overwrite a recorded `success` or `error` status back to `pending`.
4. **Maintain one comment per pull request with the newest-commit rule:** `pr_comments` tracks one `comment_id` per `(challenge_id, pr_number)` and edits it in place (recreating it if deleted on GitHub). Before creating or updating the PR comment, the worker verifies that `submissionId` is still the newest submission for that `(challenge_id, pr_number)`, preventing stale commits from overwriting newer feedback.
5. **Isolate feedback in its own best-effort queue:** `apps/worker` enqueues feedback jobs onto a dedicated `feedback` BullMQ queue with its own worker (`FEEDBACK_CONCURRENCY`, default `2`), 5 retry attempts with exponential backoff, and explicit `Retry-After` handling for `rate_limited` responses. Non-retryable errors (`permission_denied`, `unauthorized`, `validation_failed`, `not_found` on status, `invalid_response`) are logged and skipped so GitHub issues never affect grading.
6. **Use minimal GitHub App permissions and single-repo, single-permission tokens:** The GitHub App requests only **Commit statuses (Read & write)** and **Pull requests (Read & write)** for feedback, and `@grader/github` mints a fresh installation token per write call scoped to the target repository and only the single required permission (`statuses: 'write'` or `pull_requests: 'write'`).
7. **Disable feedback by default:** `GITHUB_FEEDBACK_ENABLED` defaults to `'false'` so local development and demo setups work without GitHub App credentials.

## Alternatives considered

- **Posting GitHub Check Runs (`checks: write`) with rich annotations:** Rejected in favor of Commit Statuses + a single PR comment because Check Runs require broader formatting/UI assumptions and `statuses: 'write'` + `pull_requests: 'write'` keep token scopes minimal and explicit.
- **Passing rendered text or phase inside the BullMQ job payload:** Rejected because out-of-order queue delivery or retries could overwrite newer database state with stale feedback.
- **Posting a new comment per commit:** Rejected because multiple pushes on a PR would spam the conversation thread and make it harder for reviewers and candidates to find the latest summary.
- **Posting feedback synchronously inside `processSubmission`:** Rejected because GitHub API latency, rate limits, or outages would block grading workers and risk losing grading state on transient network failures.

## Consequences

### Good

- Grading remains completely isolated from GitHub API availability.
- Out-of-order jobs and concurrent pushes cannot downgrade final commit statuses or overwrite newer PR comments.
- Public PR output cannot leak numeric scores, hidden test names (in default `summary` mode), usernames, URLs, or untrusted runner output.
- Per-call installation tokens enforce least privilege at the GitHub API boundary.

### Costs and risks

- **Inference from counts and repeated pushes:** Even without numeric scores or test IDs in `summary` mode, candidates can still infer progress from check counts across repeated pushes (mitigated by `SUBMISSION_LIMIT_PER_HOUR`, default `20`).
- **No automatic re-post after missing permissions:** When a job fails with `permission_denied`, it is skipped permanently; after an administrator accepts new App permissions on the installation, previously skipped submissions are not automatically re-synced.
- **Fixed status descriptions:** Commit status descriptions are capped at 140 characters and use fixed strings, so they cannot explain why an evaluation errored or which checks failed.
- **Public visibility on public repositories:** On public repositories, commit statuses and PR comments are visible to anyone on GitHub, not solely the submitting candidate.

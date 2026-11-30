# ADR-010: GitHub webhook intake and App authentication boundaries

Status: Accepted  
Date: 2026-11-30

## Context

The Challenge Auto-Grader receives GitHub `pull_request` events over the public internet and turns valid deliveries into queued `submissions` rows. Because GitHub webhook payloads are unauthenticated until verified and contain attacker-controlled strings (usernames, repository names, titles, branch names), the intake boundary must:

- Authenticate every webhook delivery against the exact raw HTTP bytes before any JSON parsing or database work.
- Handle duplicate and concurrent deliveries idempotently without race conditions.
- Keep GitHub App credentials optional until the worker needs them, while enforcing least privilege on App permissions.

See [docs/github-setup.md](../github-setup.md) for the developer setup walkthrough and [docs/adr/008-prisma-and-postgresql.md](008-prisma-and-postgresql.md) for the database invariants.

## Decision

1. **Verify signature over raw bytes before parsing:** `POST /webhooks/github` uses a dedicated `express.raw({ type: () => true, limit: '1mb' })` middleware registered before the global `express.json()` parser. Requests are checked in strict order: body size (`413`), HMAC SHA-256 signature via `crypto.timingSafeEqual` (`401`), `Content-Type: application/json` (`415`), and JSON parsing (`400`).
2. **One generic `401` for every signature failure:** Missing, malformed, wrong-secret, or tampered-body signatures all return the identical `401 { "error": "invalid_signature" }` response with `Cache-Control: no-store`, leaking no reason for failure.
3. **Return `202` for ignored events and unregistered repositories:** Unsupported events, bot authors, unhandled `pull_request` actions, and repositories not present in `challenges` all return `202 { "status": "ignored" }` without writing to the database.
4. **Idempotent submissions instead of a delivery log table:** Instead of storing every `X-GitHub-Delivery` UUID in a separate `webhook_deliveries` table, intake relies on `SubmissionRepository.intake()` and PostgreSQL's `UNIQUE (challenge_id, candidate_id, commit_sha)` constraint. Replayed or concurrent identical payloads return `202 { "status": "accepted" }` and produce at most one submission row.
5. **Strict validation of attacker-controlled fields:** Zod validates only `action`, `number` (`1..1000000000`), `pull_request.head.sha` (40 lowercase hex chars), `pull_request.user.login`, `pull_request.user.type`, and `repository.full_name` (no `..`). Unknown fields (PR titles, branch names, bodies) are ignored and never stored or logged.
6. **Lowercase candidate usernames:** Candidate `github_username` values are normalized to lowercase before lookup/insert, handling `P2002` unique-violation races by re-reading.
7. **GitHub App credentials optional until needed, with minimal permissions:** `loadGithubAppConfig` returns `null` when `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are unset, allowing webhook intake to run without App credentials. When configured, the GitHub App requests only `Pull requests: Read-only` and `Contents: Read-only` (write permissions deferred to Phase 9).

## Alternatives considered

- **Parsing JSON globally before signature verification:** Rejected because `express.json()` discards the original raw bytes; re-serializing JSON breaks HMAC verification and exposes the JSON parser to unauthenticated payloads.
- **Returning `404` for unregistered repositories:** Rejected because it lets callers probe which repositories are registered and causes GitHub to mark deliveries as failed.
- **Dedicated `webhook_deliveries` deduplication table:** Rejected for this phase because `UNIQUE (challenge_id, candidate_id, commit_sha)` already guarantees idempotent submission creation without extra table writes or cleanup jobs.

## Consequences

### Good

- Unauthenticated requests cannot reach JSON parsing, Zod validation, or PostgreSQL.
- Duplicate and concurrent webhook deliveries are safe and idempotent at the database level.
- Zero GitHub App private key material is required on the API host for webhook intake.

### Costs and risks

- **No delivery log table:** Without a `webhook_deliveries` table, there is less forensic history in PostgreSQL for ignored or repeated deliveries (relying on structured logs and GitHub's Recent Deliveries UI).
- **Public-repository flooding risk:** Anyone who can open PRs on a registered public challenge repository can trigger `queued` submissions; rate/quota controls are tracked for Phase 5.
- **Silent ignores for unregistered repositories:** Typoed `challenges.repo` values return `202 ignored` without alerting the caller, requiring operators to check `challenges` rows if expected PRs are ignored.
- **Database failures rely on GitHub redelivery:** If PostgreSQL is unavailable, the endpoint returns `500 { "error": "internal_error" }` and relies on GitHub's redelivery mechanism rather than buffering webhooks in memory or Redis.

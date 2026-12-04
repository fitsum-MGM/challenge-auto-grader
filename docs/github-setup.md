# GitHub Webhook & App Setup Guide

This guide walks through setting up local GitHub webhook intake from scratch: configuring environment secrets, registering a challenge repository in PostgreSQL, exposing the local API over a temporary tunnel, registering a GitHub App, and verifying end-to-end delivery.

## 1. Overview

- **What GitHub sends:** `POST /webhooks/github` requests with `X-GitHub-Event`, `X-GitHub-Delivery`, and `X-Hub-Signature-256` headers and a JSON body.
- **What the API verifies:**
  1. Payload size (`<= 1 MB`, otherwise `413`).
  2. HMAC SHA-256 signature (`X-Hub-Signature-256`) computed over the **exact raw request bytes** using `GITHUB_WEBHOOK_SECRET` (`401 invalid_signature` on any mismatch or missing/malformed header).
  3. `Content-Type: application/json` (`415 unsupported_media_type` otherwise).
  4. Valid JSON object and strict Zod schema validation for `pull_request` events (`400 invalid_payload` on malformed fields).
- **What it stores:**
  - `ping` returns `200 { "status": "pong" }` without writing to the database.
  - Non-`pull_request` events, bot authors (`type: "Bot"` or login ending in `[bot]`), actions other than `opened`/`synchronize`/`reopened`, and unregistered repositories return `202 { "status": "ignored" }` without writing to the database.
  - Valid `pull_request` events (`opened`, `synchronize`, `reopened`) for a registered challenge repository find or create a `candidates` row with `github_username` stored in **lowercase** (`display_name` stays `null`) and idempotently insert a `queued` row in `submissions` keyed by `(challenge_id, candidate_id, commit_sha)`, returning `202 { "status": "accepted" }`.

## 2. Prerequisites

- Docker and Docker Compose (v2+)
- Node.js `26` (see [.nvmrc](../.nvmrc)) and npm
- A GitHub account (to create a throwaway test repository and register a GitHub App)
- `cloudflared` (Cloudflare Tunnel CLI) for forwarding webhooks to your local machine

## 3. Environment

1. Copy `.env.example` to `.env` if you have not already:

   ```bash
   cp .env.example .env
   ```

2. Generate a strong `GITHUB_WEBHOOK_SECRET` (minimum 32 characters) and set it in `.env`:

   ```bash
   openssl rand -hex 32
   ```

   Never commit `.env` or any generated secret to Git.

3. `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` are **optional** for now and are not needed until the worker (Phase 5) fetches repository contents or posts checks. Leave them unset during webhook intake setup.

## 4. Throwaway Test Repository & Challenge Registration

1. Create a throwaway repository in your GitHub account (for example `<owner>/<repo>`).
2. Start PostgreSQL and apply database migrations:

   ```bash
   docker compose up -d --wait postgres
   set -a && source .env && set +a
   npm run db:migrate:deploy --workspace=packages/db
   ```

3. Register the throwaway repository as a challenge in PostgreSQL (replace `<owner>/<repo>` with your repository's `owner/name`):

   ```sql
   insert into challenges (id, name, repo, runner_type, config) values
   (gen_random_uuid(), 'Test challenge', '<owner>/<repo>', 'node-crud',
   '{}'::jsonb);
   ```

   Run this via `psql` in the `postgres` container:

   ```bash
   docker compose exec -T postgres psql -U "${POSTGRES_USER:-grader}" -d "${POSTGRES_DB:-grader}" -c \
     "insert into challenges (id, name, repo, runner_type, config) values (gen_random_uuid(), 'Test challenge', '<owner>/<repo>', 'node-crud', '{}'::jsonb);"
   ```

   **Why `id` is generated in the statement:** Raw SQL `INSERT` bypasses Prisma's client-side `@default(uuid())` generator, and the `challenges.id` column in PostgreSQL does not have a SQL `DEFAULT` clause, so `gen_random_uuid()` must supply the UUID primary key explicitly.

4. Build and start the API:

   ```bash
   docker compose up --build -d --wait
   ```

## 5. Receiving Webhooks Locally

Start a Cloudflare quick tunnel pointing to the local API port (`3000` by default):

```bash
cloudflared tunnel --url http://localhost:3000
```

Copy the temporary HTTPS URL printed by `cloudflared` (referred to below as `https://<tunnel-host>`).

- **Why you must not use JSON-rewriting relays:** GitHub computes `X-Hub-Signature-256` over the exact raw HTTP body bytes. Any webhook relay or proxy that parses and re-serializes the JSON body changes whitespace or key ordering and causes `401 invalid_signature`.
- **Security warning:** The quick tunnel exposes the **entire** local API (not just `/webhooks/github`) to the public internet. Run `cloudflared` only while actively testing and stop it immediately afterwards.

## 6. Registering the GitHub App

In GitHub (**Settings → Developer settings → GitHub Apps → New GitHub App**), configure the following fields:

| Field                                    | Value                                                         |
| ---------------------------------------- | ------------------------------------------------------------- |
| GitHub App name                          | `<your-app-name>` (e.g. `challenge-auto-grader-dev-<handle>`) |
| Homepage URL                             | `https://<tunnel-host>`                                       |
| Webhook → Active                         | Checked                                                       |
| Webhook URL                              | `https://<tunnel-host>/webhooks/github`                       |
| Webhook secret                           | The `GITHUB_WEBHOOK_SECRET` value from your `.env`            |
| Repository permissions → Commit statuses | **Read and write**                                            |
| Repository permissions → Pull requests   | **Read and write**                                            |
| Repository permissions → Contents        | **Read-only**                                                 |
| Subscribe to events                      | **Pull request**                                              |
| Where can this GitHub App be installed?  | **Only on this account**                                      |

- **Private key:** Only needed when running the worker with repository access or PR feedback (`GITHUB_FEEDBACK_ENABLED=true`). Keep any `.pem` files out of Git (`.gitignore` ignores `*.pem`).
- **Least privilege:** `Commit statuses: Read and write` and `Pull requests: Read and write` are used for posting `grader/auto-review` commit statuses and the single PR feedback comment (see [docs/feedback.md](./feedback.md)). If you never enable feedback, `Pull requests: Read-only` is sufficient.
- **Installation:** After creating the app, install it on **Only select repositories** and choose only your throwaway `<owner>/<repo>` repository.
- **Accepting updated permissions on an existing installation:** When you add `Commit statuses (Read and write)` or `Pull requests (Read and write)` to an existing GitHub App, GitHub does not grant them automatically. Open **Settings → Applications → Configure** for the installation (or follow the review prompt on the App's installation page) and click **Review request → Accept new permissions**.

### Enabling PR Feedback

1. Set the App credentials and feedback flag in `.env` (keep `GITHUB_FEEDBACK_ENABLED=false` if you only want webhook intake):

   ```bash
   GITHUB_APP_ID=<your-app-id>
   GITHUB_APP_PRIVATE_KEY="<pem-private-key-with-escaped-newlines>"
   GITHUB_FEEDBACK_ENABLED=true
   # Optional (1..8, default 2):
   FEEDBACK_CONCURRENCY=2
   ```

2. Restart the worker so it loads the updated environment.

### Real-Test Checklist (PR Feedback)

1. Open a pull request in `<owner>/<repo>` while `GITHUB_FEEDBACK_ENABLED=true`.
2. Confirm the `grader/auto-review` commit status appears as `pending` (`Automated review in progress`) while grading runs and transitions to `success` (`Automated review completed`) when done.
3. Confirm **one** PR comment starting with `<!-- grader-feedback:v1 -->` is created.
4. Push a second commit to the same pull request and confirm the **same** PR comment is edited in place (not duplicated), while the new commit receives its own `grader/auto-review` status.
5. Delete the PR comment manually on GitHub, push another commit, and confirm the worker recreates a single new comment and updates `pr_comments`.

## 7. End-to-End Check

1. Open a pull request in `<owner>/<repo>` from a branch containing a commit.
2. In your GitHub App settings (**Advanced → Recent Deliveries**), verify that:
   - The initial `ping` delivery (if sent) returned `200`.
   - The `pull_request` (`opened`) delivery returned **`202`** with response body `{"status":"accepted"}`.
3. Inspect PostgreSQL with `psql` to confirm one lowercase candidate and one `queued` submission were created:

   ```bash
   docker compose exec -T postgres psql -U "${POSTGRES_USER:-grader}" -d "${POSTGRES_DB:-grader}" -c \
     "SELECT id, github_username, display_name FROM candidates;"
   ```

   ```bash
   docker compose exec -T postgres psql -U "${POSTGRES_USER:-grader}" -d "${POSTGRES_DB:-grader}" -c \
     "SELECT id, challenge_id, candidate_id, pr_number, commit_sha, status FROM submissions;"
   ```

4. Push a second commit to the pull request branch (`synchronize` event). Re-run the queries above: the candidate count remains `1`, and `submissions` now has `2` rows (one per `commit_sha`).
5. In GitHub **Recent Deliveries**, click **Redeliver** on the `opened` delivery. It returns `202` and does **not** add another submission row.

## 8. Troubleshooting

| Symptom / Status                       | Likely Cause                                                                                                                                  | Resolution                                                                                                                                                     |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `401 invalid_signature`                | `GITHUB_WEBHOOK_SECRET` in `.env` does not match the GitHub App webhook secret, or an intermediary relay modified/re-serialized the JSON body | Verify the secret matches without trailing whitespace and connect directly via `cloudflared`                                                                   |
| `202 {"status":"ignored"}`             | Repository `full_name` is not registered in `challenges`, author is a bot, or `action` is not `opened`/`synchronize`/`reopened`               | Check `SELECT repo FROM challenges;` and confirm the PR action and author                                                                                      |
| `400 invalid_payload`                  | Malformed JSON or a validated field (`number`, `head.sha`, `user.login`, `repository.full_name`) failed schema checks                         | Inspect the delivery payload format in GitHub Recent Deliveries                                                                                                |
| `413`                                  | Request body exceeds the `1mb` webhook limit                                                                                                  | Ensure the webhook payload is under 1 MB                                                                                                                       |
| `415 unsupported_media_type`           | `Content-Type` header is not `application/json`                                                                                               | Set GitHub App webhook content type to `application/json`                                                                                                      |
| `500 internal_error`                   | PostgreSQL is unreachable or a database query failed                                                                                          | Check `docker compose ps` and `docker compose logs postgres api`, then click **Redeliver** in GitHub                                                           |
| Delivery timeout                       | `cloudflared` tunnel is not running, URL changed, or local API container is stopped                                                           | Restart `cloudflared` and update the GitHub App Webhook URL if the quick-tunnel hostname changed                                                               |
| `permission_denied` (feedback skipped) | GitHub App lacks `Commit statuses (Read & write)` or `Pull requests (Read & write)`, or new permissions were not accepted on the installation | Update the App permissions, accept the update under **Settings → Applications → Configure**, and note that skipped submissions are not automatically re-posted |
| `rate_limited` (feedback delayed)      | GitHub API rate limit reached for the installation token                                                                                      | The worker automatically delays and retries after the `Retry-After` window; lower `FEEDBACK_CONCURRENCY` if needed                                             |

## 9. Security Notes

- **Webhook secret:** `GITHUB_WEBHOOK_SECRET` must be at least 32 characters, stored only in `.env` (never committed), and never logged. Signature comparison uses `crypto.timingSafeEqual` over the exact raw request bytes.
- **Private key (Phase 5+):** When `GITHUB_APP_PRIVATE_KEY` is introduced in Phase 5, keep `.pem` files out of Git (ignored via `*.pem` in `.gitignore`) and never log the private key, app JWTs, or installation tokens.
- **Tunnel exposure:** `cloudflared tunnel --url http://localhost:3000` exposes every route on the API container to the internet. Shut down the tunnel as soon as testing finishes.
- **Payload validation:** All GitHub payload fields (`repository.full_name`, `pull_request.user.login`, `pull_request.head.sha`, `number`) are attacker-controlled input. They are strictly validated with Zod and regexes (rejecting `..`, shell metacharacters, and oversized strings) and are never interpolated into shell commands, file paths, or raw SQL strings.

---

Differences I found while doing the real test: none (local SQL, `curl`, and `psql` checks passed; `cloudflared` and GitHub UI steps were not executed by the agent).

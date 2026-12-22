# Challenge Auto-Grader

> **Status: early release (v0.1).** Not yet independently security-reviewed. The default `demo` mode does not execute submitted code.

Automatically evaluates candidate submissions to coding challenges:

`GitHub webhook -> Redis/BullMQ queue -> sandboxed Docker run -> tests & static analysis -> explainable advisory score -> PR feedback & reviewer dashboard`

See [docs/adr/README.md](docs/adr/README.md) for Architecture Decision Records and [docs/runbook.md](docs/runbook.md) for production operations.

## Documentation

- [System Design](docs/design.md) — end-to-end architecture and component responsibilities
- [Data Model](docs/data-model.md) — PostgreSQL and Prisma schema
- [Docker Sandbox](docs/sandbox.md) — container isolation, resource limits, and two-phase execution
- [Node CRUD Runner](docs/runners/node-crud.md) — `node-crud` challenge runner specification
- [Scoring Model](docs/scoring.md) — deterministic integer scoring and advisory adjustments
- [PR Feedback Sync](docs/feedback.md) — GitHub commit status and PR comment delivery
- [GitHub Setup](docs/github-setup.md) — configuring a GitHub App and live webhooks
- [Operations Runbook](docs/runbook.md) — deployment, monitoring, and recovery procedures
- [Architecture Decision Records](docs/adr/README.md) — ADR-001 through ADR-013 (excluding ADR-009)

## Architecture Overview

- **`apps/api`**: Express HTTP API for GitHub webhook intake (`POST /webhooks/github`), JWT authentication (`POST /auth/login`), reviewer endpoints (`/submissions`, `/results`, `/similarity`), admin retention purge (`POST /admin/retention/run`), `/health`, and `/metrics`.
- **`apps/worker`**: BullMQ worker processing grading jobs (`demo` or `runner` mode), PR feedback sync, stale-run recovery, reconciler sweeps, and periodic data retention cleanup.
- **`apps/dashboard`**: Next.js reviewer dashboard for inspecting submissions, score breakdowns, raw logs, similarity flags, and recording manual adjustments.
- **`packages/*`**: Shared libraries (`shared`, `auth`, `db`, `queue`, `sandbox`, `runners`, `scoring`, `feedback`, `similarity`, `github`).

## Quickstart (Local Development)

### Prerequisites

- Node.js 26 (see `.nvmrc`)
- Docker and Docker Compose (v2+)

### Setup and Start

1. Copy `.env.example` to `.env` and set strong local values for `POSTGRES_PASSWORD`, `JWT_SECRET`, and `GITHUB_WEBHOOK_SECRET`:

```bash
cp .env.example .env
sed -i "s|^JWT_SECRET=.*|JWT_SECRET=$(openssl rand -hex 32)|" .env
sed -i "s|^GITHUB_WEBHOOK_SECRET=.*|GITHUB_WEBHOOK_SECRET=$(openssl rand -hex 32)|" .env
```

2. Build and start PostgreSQL, Redis, API, worker, and dashboard (`3000` API, `3001` dashboard, `5433` Postgres, `6380` Redis):

```bash
docker compose up --build -d
```

> **Note:** Docker Compose runs the worker in `WORKER_HANDLER=demo` mode by default. To execute real `node-crud` submissions in `runner` mode on a dedicated host, also build the dependency image with `npm run challenge:build:node-crud`.

3. Apply database migrations and seed sample challenges + reviewer user:

```bash
npm ci
npm run build
set -a && source .env && set +a
npm run db:migrate:deploy --workspace=packages/db
SEED_REVIEWER_PASSWORD="demo-reviewer-password-123" npm run db:seed --workspace=packages/db
```

4. Check service health:

```bash
curl http://127.0.0.1:3000/health
```

5. Run the demo script. It seeds challenges, sends two signed webhook deliveries and lists the submissions it created. In the default `demo` mode no code is executed, so no scores appear. To see real scores, use `runner` mode (see "Security & Residual Risk Disclosure" below):

```bash
./scripts/demo.sh
```

6. Stop or wipe local data:

```bash
# Stop containers
docker compose down

# Stop containers and wipe PostgreSQL data volume
docker compose down -v
```

See [docs/github-setup.md](docs/github-setup.md) for configuring live GitHub App webhooks.

### Dashboard login (local demo only)

Open <http://localhost:3001/login> and sign in with `reviewer@example.com` and the password you set in `SEED_REVIEWER_PASSWORD` (`demo-reviewer-password-123` in the commands above). These are demo credentials for local use only. Never use this account or password on a server other people can reach.

## Environment Variables

All configuration is validated at startup via `@grader/shared` (`loadConfig` / `loadWorkerConfig`). See [.env.example](.env.example) for local defaults:

| Variable                                                             | Component              | Description                                                                                              |
| -------------------------------------------------------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------- |
| `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `POSTGRES_PORT` | Compose / DB           | PostgreSQL connection credentials and host port (`5433`).                                                |
| `DATABASE_URL`                                                       | API / Worker           | PostgreSQL connection string.                                                                            |
| `TEST_DATABASE_URL`                                                  | Tests                  | Test database URL; must end in `_test`.                                                                  |
| `REDIS_PORT`, `REDIS_URL`                                            | Compose / API / Worker | Redis connection URL (`redis://127.0.0.1:6380`).                                                         |
| `TEST_REDIS_URL`                                                     | Tests                  | Test Redis URL; must use DB index `/15`.                                                                 |
| `PORT`, `DASHBOARD_PORT`, `API_BASE_URL`                             | API / Dashboard        | HTTP listen ports (`3000` API, `3001` dashboard) and API base URL used by the dashboard.                 |
| `COOKIE_SECURE`                                                      | Dashboard              | Sets the `Secure` cookie flag (`false` in Compose for local HTTP; defaults to `true` in production).     |
| `LOG_LEVEL`                                                          | API / Worker           | Pino log level (`fatal`..`silent`, default `info`).                                                      |
| `JWT_SECRET`, `JWT_TTL_SECONDS`                                      | API                    | HS256 JWT signing secret (`>= 32` chars) and TTL (`60..86400`, default `900`).                           |
| `GITHUB_WEBHOOK_SECRET`                                              | API                    | HMAC-SHA256 webhook verification secret (`>= 32` chars).                                                 |
| `LOGIN_RATE_LIMIT_MAX`, `LOGIN_RATE_LIMIT_WINDOW_SECONDS`            | API                    | Failed login attempts per window (`1..100`, default `10`) and window (`1..86400`, default `900`).        |
| `TRUST_PROXY`                                                        | API                    | Trusted reverse-proxy hop count (`0..10`, default `0`).                                                  |
| `CORS_ORIGIN`                                                        | API                    | Comma-separated allowed browser origins (`*` is rejected when `NODE_ENV=production`).                    |
| `SUBMISSION_LIMIT_PER_HOUR`                                          | API                    | Max new submissions per candidate per hour (`1..1000`, default `20`).                                    |
| `METRICS_TOKEN`                                                      | API                    | Optional bearer token (`>= 16` chars) for `/metrics` scraping.                                           |
| `DATA_RETENTION_DAYS`, `RETENTION_SWEEP_INTERVAL_MS`                 | API / Worker           | Retention period in days (`1..3650`, default `90`) and sweep interval in ms (default `86400000`).        |
| `WORKER_HANDLER`                                                     | Worker                 | `demo` (safe default) or `runner` (executes Docker sandboxes on a dedicated host).                       |
| `WORKER_CONCURRENCY`, `JOB_TIMEOUT_SECONDS`                          | Worker                 | Concurrent grading jobs (`1..16`, default `2`) and job timeout (`1..3600`, default `300`).               |
| `RECONCILE_INTERVAL_SECONDS`, `RECONCILE_AFTER_SECONDS`              | Worker                 | Queue reconciler sweep interval (`5..3600`, default `60`) and age threshold (`5..86400`, default `300`). |
| `STALE_RUN_THRESHOLD_MS`, `STALE_SWEEP_INTERVAL_MS`                  | Worker                 | Stale `running` job recovery threshold (`900000`) and sweep interval (`60000`).                          |
| `SANDBOX_ROOT`                                                       | Worker (`runner`)      | Absolute host path for per-run sandbox workspaces.                                                       |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`                            | Worker                 | GitHub App credentials for tarball fetch (`runner`) and PR feedback sync.                                |
| `NODE_CRUD_DEPS_IMAGE`, `NODE_CRUD_HARNESS_IMAGE`                    | Worker (`runner`)      | Pre-built dependency image (`grader-node-crud-deps:1`) and harness image (`node:26-slim`).               |
| `MAX_REPO_SIZE_KB`, `MAX_GITHUB_RETRIES`                             | Worker                 | Max repository tarball size (`51200`) and GitHub API retry count (`4`).                                  |
| `GITHUB_FEEDBACK_ENABLED`, `FEEDBACK_CONCURRENCY`                    | Worker                 | Enables PR status/comment sync (`false` by default) and feedback worker concurrency (`2`).               |

## Security & Residual Risk Disclosure

> **Important — Residual Risk Acceptance Required Before Running Untrusted Code:**
>
> Standard Docker containers share the host Linux kernel. While `@grader/sandbox` enforces defense-in-depth hardening (`--network none` during tests, `--read-only` rootfs, `--cap-drop ALL`, `--security-opt no-new-privileges`, non-root `--user 65534:65534`, `--pids-limit`, `--memory`/`--memory-swap`, `--cpus`, bounded `tmpfs`, `--pull never`, and sanitized environment variables) and an automated adversarial test suite (`tests/security/sandbox-adversarial.test.ts`), container escape via a Linux kernel vulnerability remains a non-zero residual risk.
>
> Operators **must** accept this residual risk and mitigate it by:
>
> 1. Running `WORKER_HANDLER=runner` only on a **dedicated, isolated worker VM** with no sensitive host secrets, no access to internal metadata/control-plane networks, and **never** mounting `/var/run/docker.sock` inside another container.
> 2. Upgrading the container runtime to **gVisor (`runsc`)** or **Firecracker microVMs** (see [ADR-002](docs/adr/002-docker-sandbox-isolation.md)) if stronger kernel-level isolation is required.

### Additional API & Sandbox Controls

- **Webhook replay & rate limiting:** `POST /webhooks/github` verifies HMAC-SHA256 signatures on raw request bytes, deduplicates `X-GitHub-Delivery` UUIDs in Redis (`SET delivery:<id> 1 EX 86400 NX`), and enforces per-IP rate limiting alongside per-candidate rolling submission caps (`SUBMISSION_LIMIT_PER_HOUR`).
- **Login brute-force protection:** `POST /auth/login` enforces both per-IP and per-account (SHA-256 email hash) rate limiters on failed attempts. Note: rate-limit counters are currently in-memory per API process (`TRUST_PROXY` must match reverse-proxy hops).
- **HTTP security headers & CORS:** `helmet` enforces strict CSP (`default-src 'none'`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, explicit payload limits (`1mb` webhooks, `10kb` JSON), and strict `CORS_ORIGIN` allowlisting.
- **Data retention:** Expired submissions, dependent results/runs/flags, raw log files, and orphaned candidates older than `DATA_RETENTION_DAYS` are purged automatically by the worker or on demand by an admin via `POST /admin/retention/run`.

## Adding a New Challenge Type (`ChallengeRunner` Guide)

1. **Create the runner implementation** in `packages/runners/src/<challenge-id>/index.ts` implementing `ChallengeRunner` from [packages/runners/src/runner.ts](packages/runners/src/runner.ts):
   - Accept `{ workspaceDir, signal, logger }` in `run(input)`.
   - Run candidate code exclusively via `SandboxRunner` (`@grader/sandbox`), keeping official test suites outside the candidate workspace and enforcing `--network none` during test execution.
   - Return a validated `RunnerResult` (`outcome`, `HarnessReport`, allowlisted `findings`, optional `server` status).
   - Reference implementations: [packages/runners/src/node-crud/index.ts](packages/runners/src/node-crud/index.ts) and [packages/runners/src/go-api/index.ts](packages/runners/src/go-api/index.ts).
2. **Export and register the runner** in [packages/runners/src/index.ts](packages/runners/src/index.ts) and register an instance on `createRunnerRegistry()` in [apps/worker/src/index.ts](apps/worker/src/index.ts).
3. **Add unit and Docker tests** (`*.test.ts` and `*.docker.test.ts`) next to the runner, and seed the new `runnerType` in [packages/db/src/seed.ts](packages/db/src/seed.ts).

## Testing & Verification

```bash
# Lint, format, typecheck, and build
npm run lint
npm run format:check
npm run typecheck
npm run build

# Unit & DB/Redis integration tests
TEST_DATABASE_URL="postgresql://grader:changeme_local_dev_only@127.0.0.1:5433/grader_test" \
TEST_REDIS_URL="redis://127.0.0.1:6380/15" \
npm test

# Adversarial sandbox security suite (requires Docker + node:26-slim)
docker pull node:26-slim
RUN_DOCKER_TESTS=1 npx vitest run tests/security/sandbox-adversarial.test.ts
```

## Scores & Feedback

- See [docs/scoring.md](docs/scoring.md) for the deterministic scoring model and [docs/feedback.md](docs/feedback.md) for GitHub PR feedback sync.
- Stored scores are **advisory** (`advisory: true`) to support human review and are never used as an automatic pass/fail gate without reviewer inspection.

## License

Licensed under the [Apache License 2.0](LICENSE).

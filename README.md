# challenge-auto-grader

automatically grades coding challenge submissions: GitHub webhook → queue → sandboxed Docker run → tests → explainable score.

## Run locally

### Prerequisites

- Docker and Docker Compose (v2+)

### Setup and start

1. Copy `.env.example` to `.env` and set a password for `POSTGRES_PASSWORD`:

```bash
cp .env.example .env
```

2. Build and start Postgres, Redis, and the API:

```bash
docker compose up --build
```

See [docs/github-setup.md](docs/github-setup.md) to configure GitHub webhook intake locally.

### Check health

```bash
curl http://127.0.0.1:3000/health
```

Expected response: `{"status":"ok"}`.

### Stop

```bash
docker compose down
```

### Wipe data

To stop the stack and remove the Postgres data volume:

```bash
docker compose down -v
```

## Database

See [docs/data-model.md](docs/data-model.md) for the entity-relationship diagram and database-enforced constraints.

1. Start the stack:

```bash
docker compose up -d
```

2. Export the variables from `.env` in your shell so the Prisma CLI and seed script can read `DATABASE_URL`:

```bash
set -a && source .env && set +a
```

3. Run migrations:

```bash
# Apply existing migrations
npm run db:migrate:deploy --workspace=packages/db

# Or create and apply a new migration during development
npm run db:migrate:dev --workspace=packages/db
```

4. Seed sample challenges and a locked reviewer user (refuses to run if `NODE_ENV=production`):

```bash
npm run db:seed --workspace=packages/db
```

5. Reset the development database (removes the Postgres data volume so you can re-migrate and re-seed from scratch):

```bash
docker compose down -v
```

6. Run the database integration tests (`TEST_DATABASE_URL` must point to a database whose name ends in `_test`, otherwise the test guard aborts before connecting):

```bash
TEST_DATABASE_URL="postgresql://grader:changeme_local_dev_only@127.0.0.1:5433/grader_test" npm test
```

## Security

### Login rate limiting

`POST /auth/login` enforces two independent rate limiters that count only failed attempts (`status >= 400`); successful logins do not count toward the limit:

- **Per-client limiter:** keyed by `req.ip`.
- **Per-account limiter:** keyed by the SHA-256 hash of the trimmed, lowercased `email` (applied whether or not the account exists).

Configure the limits via environment variables:

- `LOGIN_RATE_LIMIT_MAX`: failed attempts allowed per window (`1..100`, default `10`).
- `LOGIN_RATE_LIMIT_WINDOW_SECONDS`: window length in seconds (`1..86400`, default `900`).

### Trust proxy (`TRUST_PROXY`)

`TRUST_PROXY` sets Express's `trust proxy` hop count (`0..10`, default `0`). When `0`, `X-Forwarded-For` is ignored and `req.ip` comes from the direct TCP socket. Set `TRUST_PROXY` to match the exact number of trusted reverse proxies in front of the API in your deployment—too low causes all clients behind a proxy to share one IP bucket, and too high lets clients spoof `X-Forwarded-For` to bypass per-IP rate limiting.

### In-memory limiter limitation

The current login rate limiter uses an in-memory store per API process. Counters reset on process restart and are not shared across multiple API instances; a Redis-backed store is planned for multi-instance deployments.

### Per-candidate submission limit

`POST /webhooks/github` enforces a per-candidate rolling submission limit across all challenges over a fixed 1-hour (`3600`-second) window (`SUBMISSION_LIMIT_PER_HOUR`, `1..1000`, default `20`):

- Counts are computed directly in PostgreSQL under a per-candidate transaction advisory lock (`pg_advisory_xact_lock`), so concurrent webhook deliveries for the same candidate cannot bypass the cap.
- Idempotent redeliveries of an existing `(challenge, candidate, commit)` submission are checked before the limit and are never blocked.
- **Trade-off:** Once a candidate exceeds the limit, newer commits are ignored (`202 {"status":"ignored"}`) without queueing until older submissions age out of the 1-hour window; the default of `20` per hour is generous for this reason.

## Sandbox

`@grader/sandbox` runs untrusted code inside isolated Docker containers (`--network none`, `--read-only`, `--cap-drop ALL`, `--security-opt no-new-privileges`, `--user 65534:65534`, `--pids-limit`, `--memory`/`--memory-swap`, `--cpus`, `--tmpfs /tmp:rw,noexec,nosuid,nodev`, `--pull never`).

For challenges that expose a network server, `runWithServer()` runs the untrusted server in container A (`--network none`) and a separate test harness in container B (`--network container:<server>`). They share only the empty loopback namespace (`127.0.0.1`) while keeping separate PID namespaces, filesystems, `/tmp` mounts, and `stdout`/`stderr` streams—so only the harness `stdout` is trusted, and a runner only permits joining `grader-sandbox-*` containers that it started and still tracks as running. See [docs/sandbox.md](docs/sandbox.md) for the full threat model and trust boundary.

### Requirements

- A running Docker daemon accessible to the user running the service/tests.
- Pre-pull the sandbox base image (the runner enforces `--pull never`):

```bash
docker pull node:26-slim
```

### Running the Docker sandbox tests

Unit tests in `packages/sandbox` run without Docker. The container integration tests require `SANDBOX_TESTS=1`:

```bash
SANDBOX_TESTS=1 npm test --workspace=packages/sandbox
```

> **Warning:** The `SANDBOX_TESTS=1` suite executes hostile payloads (output floods, OOM allocation, network/privilege probes) inside Docker containers. Run it only on a development machine, never in production.

### Running the worker in `runner` mode

- The `docker compose` `worker` service stays in `WORKER_HANDLER=demo` mode.
- **Never mount `/var/run/docker.sock` into a container.** To run real challenge evaluations (`WORKER_HANDLER=runner`), run the worker process directly on a dedicated host that has Docker daemon access, with `SANDBOX_ROOT`, `GITHUB_APP_ID`, and `GITHUB_APP_PRIVATE_KEY` configured, and build `grader-node-crud-deps:1` first (`npm run challenge:build:node-crud`).

### GitHub PR feedback sync

See [docs/feedback.md](docs/feedback.md) for feedback modes, privacy guarantees, and sync behavior (and [docs/adr/013-pr-feedback.md](docs/adr/013-pr-feedback.md) for the design rationale).

- `GITHUB_FEEDBACK_ENABLED` defaults to `false` (off) so demo and local setups do not require GitHub App credentials.
- Before setting `GITHUB_FEEDBACK_ENABLED=true`, ensure your GitHub App has **Commit statuses (Read & write)** and **Pull requests (Read & write)** permissions, and provide `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` (with optional `FEEDBACK_CONCURRENCY` in `1..8`, default `2`).

## Scores

See [docs/scoring.md](docs/scoring.md) for the scoring model, category weights, scorability rules, and worked examples (and [docs/adr/012-scoring-model.md](docs/adr/012-scoring-model.md) for the design rationale).

Each scorable grading run produces one row in `results` containing `tests_passed`, `tests_total`, `score_total` (`0.00`–`100.00`), `score_breakdown` (per-category scores, effective weights, and requirement checklist details), and `quality` (runner findings, server status, and attempt selection metadata). Stored scores are **advisory** to support human review and are never used as an automatic pass/fail gate without reviewer inspection.

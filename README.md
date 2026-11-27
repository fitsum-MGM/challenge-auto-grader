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

### Database migrations (Prisma)

Export the variables from `.env` in your shell so the Prisma CLI can read `DATABASE_URL`:

```bash
set -a && source .env && set +a
npm run db:migrate:dev --workspace=packages/db
```

To apply existing migrations without creating a new one:

```bash
set -a && source .env && set +a
npm run db:migrate:deploy --workspace=packages/db
```

### Test database

Postgres automatically creates the `grader_test` database on initial volume creation via `docker/postgres/init/01-create-test-db.sql` mounted at `/docker-entrypoint-initdb.d`.

If you already have an existing Postgres data volume, run `docker compose down -v` once so the init script executes on a fresh volume.

Set `TEST_DATABASE_URL` in `.env` (see `.env.example`) to point at `grader_test` on the published host port; the database name must end in `_test`.

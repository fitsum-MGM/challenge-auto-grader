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

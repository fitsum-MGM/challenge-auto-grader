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

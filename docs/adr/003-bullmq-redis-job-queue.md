# ADR-003: BullMQ and Redis for Job Processing

Status: Accepted

## Context

GitHub webhook intake must respond quickly (`202 Accepted`) while grading runs take seconds to minutes inside Docker containers. The system also needs concurrency control, exponential backoff retries for transient failures, and a separate queue for GitHub PR feedback sync.

## Decision

Use Redis and BullMQ (`packages/queue`) for asynchronous grading (`submissions`) and PR feedback (`feedback`) job queues, backed by PostgreSQL as the source of truth for submission state, plus a database reconciler and stale-run detector.

## Consequences

- Decouples HTTP intake from long-running Docker execution and supports bounded worker concurrency (`WORKER_CONCURRENCY`).
- Requires operating Redis alongside PostgreSQL; because Redis is treated as an execution queue rather than durable state, lost jobs are recovered by the worker reconciler.

## Deferred Alternatives

- **PostgreSQL `SKIP LOCKED` job table:** Deferred to avoid building custom retry/backoff, stalled-job, and worker-heartbeat mechanics that BullMQ provides out of the box.
- **Cloud-managed queues (SQS / Cloud Tasks):** Deferred to keep local development and self-hosted deployments self-contained via `docker compose`.

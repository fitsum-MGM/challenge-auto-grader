# ADR-008: PostgreSQL with Prisma for persistence

Status: Accepted  
Date: 2026-11-27

## Context

The Challenge Auto-Grader needs durable storage for challenges, candidates, submissions, grading runs, scored results, similarity flags, reviewer/admin accounts, and an audit log.

The persistence layer must enforce:

- **Relational integrity that cannot be bypassed:** submissions reference challenges and candidates, grading runs reference submissions, results belong 1:1 to runs, and historical records must never be silently deleted.
- **Database-level invariants:** idempotent webhook intake requires uniqueness on `(challenge_id, candidate_id, commit_sha)`, scores and test counts must stay within valid bounds, and similarity pairs must be stored once in canonical order.
- **Concurrent writers:** the API (webhook intake, re-grade requests) and multiple BullMQ workers (status transitions, run results) write concurrently, so idempotency and compare-and-set status updates must be safe under race conditions.
- **Reporting queries:** the reviewer dashboard filters, sorts, and joins across challenges, submissions, runs, scores, and similarity flags.

## Decision

Use **PostgreSQL** as the primary database and **Prisma** (`@prisma/client` with `@prisma/adapter-pg`) as the TypeScript data access layer in `packages/db`.

All structural and data invariants—unique constraints, `ON DELETE RESTRICT` foreign keys, enum types, and `CHECK` constraints—live in PostgreSQL so they hold regardless of which service or script writes to the database.

## Alternatives considered

- **MongoDB:** Lacks native multi-table foreign keys, `ON DELETE RESTRICT`, and relational `CHECK` constraints across normalized entities, pushing integrity enforcement into application code where concurrent writers can bypass it.
- **SQLite:** Single-writer file locking does not fit concurrent API and worker containers running in separate processes, and it lacks native `UUID`, `TIMESTAMPTZ`, and strict enum types.
- **Drizzle / TypeORM / plain SQL:** Plain SQL loses generated end-to-end TypeScript types for queries, while TypeORM relies on decorator-heavy runtime metadata; Drizzle is a viable lightweight alternative, but Prisma provides a declarative schema, built-in migration workflow, and a strong typed client that fits the team's workflow.

## Consequences

### Good

- Strong relational guarantees (`UNIQUE`, `CHECK`, `ON DELETE RESTRICT`, enums) enforced by PostgreSQL, backed by integration tests in `packages/db`.
- Type-safe queries and generated model/enum types shared across `apps/api` and `apps/worker` via `@grader/db`.
- Clean migration history via `prisma migrate` and an explicit, testable repository boundary for idempotent intake and compare-and-set status transitions.

### Costs and risks

- `CHECK` constraints are hand-written SQL in migrations because Prisma's schema language cannot express them, requiring `--create-only` edits during migration authoring.
- The generated Prisma client is not committed to Git, so every root script (`lint`, `typecheck`, `build`, `test`) must run `db:generate` first.
- Prisma error `meta` shapes (such as `driverAdapterError.cause.constraint.index` in Prisma 7) can change across major versions, so duplicate and concurrency integration tests must guard idempotency behavior.
- Prisma packages ship npm install scripts (`prisma`, `@prisma/engines`), which need explicit review in a follow-up `allowScripts` configuration.

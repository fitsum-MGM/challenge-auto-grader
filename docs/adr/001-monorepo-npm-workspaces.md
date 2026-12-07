# ADR-001: Monorepo with npm Workspaces

Status: Accepted

## Context

The Challenge Auto-Grader consists of three runtime applications (`apps/api`, `apps/worker`, `apps/dashboard`) and multiple shared domain libraries (`shared`, `auth`, `db`, `queue`, `sandbox`, `runners`, `scoring`, `feedback`, `similarity`, `github`). These components share strict TypeScript types, Zod schemas, database models, and queue contracts.

## Decision

Organize the repository as a single TypeScript monorepo managed by native `npm` workspaces (`packages/*` and `apps/*`), with a shared `tsconfig.base.json`, unified ESLint/Prettier configuration, and a root Vitest workspace configuration.

## Consequences

- Shared contracts (`@grader/shared`, `@grader/db`, `@grader/queue`) are type-checked and tested together on every PR, preventing schema drift between API, worker, and dashboard.
- Requires building internal `packages/*` before running typecheck/lint in dependent apps, handled via root `npm run build` and `npm run typecheck` scripts.

## Deferred Alternatives

- **Turborepo / Nx:** Deferred to avoid extra build-orchestration tooling while workspace count remains small and `npm` scripts stay fast.
- **Polyrepo with published npm packages:** Deferred because publishing internal packages on every schema or contract change adds unnecessary release overhead.

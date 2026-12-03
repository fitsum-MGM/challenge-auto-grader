# Data Model

Schema source of truth: [packages/db/prisma/schema.prisma](../packages/db/prisma/schema.prisma) and [initial migration](../packages/db/prisma/migrations/20261127113833_init/migration.sql).

```mermaid
erDiagram
  challenges {
    uuid id PK
    text name
    text repo UK
    text runner_type
    jsonb config
    timestamptz created_at
  }

  candidates {
    uuid id PK
    text github_username UK
    text display_name
    timestamptz created_at
  }

  submissions {
    uuid id PK
    uuid challenge_id FK
    uuid candidate_id FK
    integer pr_number
    text commit_sha
    submission_status status
    timestamptz created_at
  }

  grading_runs {
    uuid id PK
    uuid submission_id FK
    submission_status status
    timestamptz started_at
    timestamptz finished_at
    text failure_reason
    integer attempt
    jsonb runner_output "nullable"
  }

  results {
    uuid id PK
    uuid run_id FK,UK
    integer tests_passed
    integer tests_total
    jsonb quality
    decimal score_total
    jsonb score_breakdown
    text log_reference
  }

  score_adjustments {
    uuid id PK
    uuid result_id FK
    uuid user_id FK
    decimal delta
    text note
    timestamptz created_at
  }

  similarity_flags {
    uuid id PK
    uuid submission_a FK
    uuid submission_b FK
    decimal similarity
    jsonb details
    boolean reviewed
  }

  users {
    uuid id PK
    text email UK
    text password_hash
    user_role role
    timestamptz created_at
  }

  audit_log {
    uuid id PK
    uuid user_id FK "nullable"
    text action
    text target
    timestamptz created_at
  }

  submission_statuses {
    uuid submission_id PK,FK
    text state
    timestamptz posted_at
  }

  pr_comments {
    uuid id PK
    uuid challenge_id FK
    integer pr_number
    bigint comment_id
    timestamptz updated_at
  }

  challenges ||--o{ submissions : "has"
  challenges ||--o{ pr_comments : "tracks"
  candidates ||--o{ submissions : "submits"
  submissions ||--o{ grading_runs : "evaluated_by"
  submissions ||--o| submission_statuses : "records"
  grading_runs ||--o| results : "produces"
  results ||--o{ score_adjustments : "adjusted_by"
  users ||--o{ score_adjustments : "authors"
  submissions ||--o{ similarity_flags : "submission_a"
  submissions ||--o{ similarity_flags : "submission_b"
  users |o--o{ audit_log : "records"
```

## Database-Enforced Rules

| Rule Category                | Target                                                                           | Enforcement                                                                                                                      |
| ---------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Unique constraints           | `challenges.repo`, `candidates.github_username`, `users.email`, `results.run_id` | Single-column `UNIQUE` indexes                                                                                                   |
| Composite unique constraints | `submissions(challenge_id, candidate_id, commit_sha)`                            | Idempotent submission intake                                                                                                     |
| Composite unique constraints | `similarity_flags(submission_a, submission_b)`                                   | One flag record per ordered pair                                                                                                 |
| Composite unique constraints | `pr_comments(challenge_id, pr_number)`                                           | One feedback comment per PR per challenge                                                                                        |
| `CHECK` constraints          | `results`                                                                        | `score_total BETWEEN 0 AND 100`, `tests_passed >= 0`, `tests_passed <= tests_total`                                              |
| `CHECK` constraints          | `similarity_flags`                                                               | `similarity BETWEEN 0 AND 1`, `submission_a < submission_b` (canonical order)                                                    |
| `CHECK` constraints          | `score_adjustments`                                                              | `delta BETWEEN -100 AND 100`, `delta <> 0`, `char_length(note) BETWEEN 1 AND 1000`                                               |
| `CHECK` constraints          | `submission_statuses`                                                            | `state IN ('pending', 'success', 'error')`                                                                                       |
| `CHECK` constraints          | `pr_comments`                                                                    | `pr_number > 0`, `comment_id > 0`                                                                                                |
| Foreign keys                 | All foreign keys                                                                 | `ON DELETE RESTRICT` (referenced history cannot be silently deleted); `audit_log.user_id` is nullable for unknown-account events |
| Enum `submission_status`     | `submissions.status`, `grading_runs.status`                                      | `queued`, `running`, `completed`, `failed`, `timed_out`, `error`                                                                 |
| Enum `user_role`             | `users.role`                                                                     | `admin`, `reviewer`                                                                                                              |

## Result Payloads

- `results.quality`: JSON object containing `{ findings, server, attempts, selectedAttempt }` for the selected runner attempt (`findings` from the runner, `server` status or `null`, total `attempts` executed, and 0-based `selectedAttempt` index).
- `results.score_breakdown`: JSON object conforming to `scoreResultSchema` (`scoringVersion`, `total`, `partial`, `unmeasured`, `notes`, `tests`, and per-category `functional`, `checklist`, `hygiene`, `quality`, `documentation` breakdowns).

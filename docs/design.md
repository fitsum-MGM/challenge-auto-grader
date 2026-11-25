# Challenge Auto-Grader: Design Document

Author: Fitsum · Status: Draft v0.1 · Last updated: November 25, 2026

## 1. Summary

The Challenge Auto-Grader receives coding-challenge submissions from candidates (GitHub forks and pull requests), runs them in an isolated sandbox against an official test suite, analyzes code quality, computes an explainable score, and reports the result back on the pull request and on a reviewer dashboard.

It is a **screening aid for human reviewers**, not an automated hiring decision.

## 2. Background and problem

Mereb publishes applicant challenge repositories (Node CRUD, React, Go, PHP, Flutter, Android and others). Candidates submit solutions through forks and pull requests. Based on what the public repositories show, each submission has to be reviewed by hand: a reviewer clones the fork, installs dependencies, runs it, reads the code and forms an opinion.

Problems this likely causes:

- Review is slow, so reviewer time is spent on weak submissions as well as strong ones.
- Review is inconsistent: two reviewers may check different things.
- Submissions are hard to compare side by side.
- Copying between forks of the same task is hard to notice.
- Running unknown code on a reviewer's own machine is a security risk.

### Assumptions to verify with the team

| #   | Assumption                                                            | How to verify                                                          |
| --- | --------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A1  | Manual review of challenge submissions is a real cost for the team    | Ask reviewers how many submissions they handle and how long each takes |
| A2  | The challenge repositories are still in active use                    | Ask the team lead                                                      |
| A3  | I am allowed to use the challenge repositories and create sample data | Ask my manager                                                         |
| A4  | A separate machine or VM can be used to run untrusted code            | Ask the team lead or DevOps                                            |

If A1 or A2 turns out to be false, the project should be re-scoped (see Open questions).

## 3. Goals and non-goals

### Goals

- G1. Automatically grade a submission within minutes of it being opened.
- G2. Run untrusted candidate code safely.
- G3. Produce an explainable score: every point must be traceable to a check.
- G4. Support multiple challenge types through a plugin-style runner interface.
- G5. Flag suspiciously similar submissions for human review.
- G6. Give reviewers a dashboard to list, filter, compare and re-grade submissions.
- G7. Be reliable: retries, idempotency, no lost submissions.
- G8. Be operable: logs, metrics, health checks, documented setup.

### Non-goals

- Making final hiring decisions or auto-rejecting candidates.
- Being a general-purpose online judge for arbitrary code.
- Judging visual design or UX quality (first versions check behavior only).
- Replacing interviews or human code review.
- Supporting every language and framework at launch (first runner: Node CRUD; second: React or Go).

## 4. Users

| User                 | What they need                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------ |
| Reviewer             | A ranked list of submissions, a clear score breakdown, logs for failures, similarity flags |
| Admin                | Manage challenges, runners, scoring weights and reviewer accounts                          |
| Candidate (indirect) | A clear automated comment on their pull request explaining the result                      |
| Challenge author     | A simple way to add tests and requirements for a new challenge                             |

## 5. Requirements

### Functional

- FR1. Receive GitHub webhooks for pull request opened, synchronized and reopened events on registered challenge repositories.
- FR2. Verify every webhook signature before processing.
- FR3. Store each submission with a unique identity (challenge, candidate, commit SHA).
- FR4. Queue grading jobs and process them with workers.
- FR5. Clone the exact commit and run it in an isolated sandbox with resource limits.
- FR6. Run the official test suite for the challenge against the submission.
- FR7. Run static checks (lint, complexity, repository hygiene).
- FR8. Compute a weighted, explainable score.
- FR9. Post a summary comment and a commit status on the pull request.
- FR10. Compare submissions of the same challenge and record similarity flags.
- FR11. Provide an authenticated dashboard and API for reviewers.
- FR12. Allow reviewers to re-grade a submission and to add a manual note or score adjustment.

### Non-functional

| Area           | Requirement                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| Security       | Candidate code never runs outside the sandbox; no secrets reachable from the sandbox; webhooks authenticated   |
| Reliability    | No lost jobs; duplicate events are harmless; failed jobs retry with limits                                     |
| Performance    | A typical submission is graded within 5 minutes; the system handles a burst of 30 submissions by queueing them |
| Explainability | Every score has a visible breakdown and raw logs                                                               |
| Privacy        | Store only the candidate data needed; role-based access; defined retention                                     |
| Operability    | Structured logs, metrics, health checks, one-command local setup                                               |
| Extensibility  | Adding a challenge type means writing a runner, not changing core code                                         |

## 6. Architecture

```
 GitHub (PR / fork)
      | webhook
      v
  API service ---- verify signature, store submission ----> PostgreSQL
      | enqueue job                                             ^
      v                                                         | results
  Redis (BullMQ queue)                                          |
      | pull job                                                |
      v                                                         |
  Worker --- clone commit --- select runner --- docker run ----+
      |                                   |
      |                                   v
      |                            Sandbox container
      |                    (no network, limits, non-root)
      v
  GitHub (PR comment + commit status)

  Dashboard (Next.js) --- reads via API ---> PostgreSQL
```

### Components

| Component                 | Responsibility                                                    |
| ------------------------- | ----------------------------------------------------------------- |
| API (Express, TypeScript) | Webhook intake, authentication, reviewer REST API, job enqueueing |
| Worker (BullMQ)           | Executes grading jobs, talks to Docker and GitHub                 |
| Runners (package)         | One module per challenge type, implementing a common interface    |
| Scoring (package)         | Turns raw results into a weighted score and breakdown             |
| Similarity (package)      | Normalizes, fingerprints and compares submissions                 |
| Shared (package)          | Types, config loader, logger                                      |
| Dashboard (Next.js)       | Reviewer UI                                                       |
| PostgreSQL                | Durable state                                                     |
| Redis                     | Job queue                                                         |

## 7. Key flows

### 7.1 Normal submission

1. A candidate opens or updates a pull request on a challenge repository.
2. GitHub sends a webhook. The API verifies the HMAC signature on the raw body.
3. The API derives an idempotency key (challenge, candidate, commit SHA). If it already exists, it returns 200 and does nothing.
4. Otherwise it stores the submission as queued, enqueues a job, and returns 200 immediately.
5. A worker takes the job and marks the submission running.
6. The worker gets a short-lived GitHub installation token and clones the exact commit with a size limit.
7. The worker selects the runner for the challenge and executes the install and test phases in the sandbox.
8. The worker runs static analysis and calculates the score.
9. Results and raw logs are saved; status becomes completed.
10. The worker posts a pull request comment and sets a commit status.
11. The similarity job compares the new submission against earlier ones for the same challenge.

### 7.2 Re-grade

A reviewer clicks re-grade. The API creates a new grading run linked to the same submission and enqueues it. Old runs are kept for history.

### 7.3 Failure

If a step fails (clone error, sandbox crash, timeout), the worker records the reason, retries when the failure is transient, and finally marks the run failed with a clear reason. A failed run never silently disappears.

## 8. Data model

| Table            | Key fields                                                                                                |
| ---------------- | --------------------------------------------------------------------------------------------------------- |
| challenges       | id, name, repo, runner_type, config (JSON: weights, limits, test suite reference)                         |
| candidates       | id, github_username, display_name (optional)                                                              |
| submissions      | id, challenge_id, candidate_id, pr_number, commit_sha, status, created_at                                 |
| grading_runs     | id, submission_id, status, started_at, finished_at, failure_reason, attempt                               |
| results          | id, run_id, tests_passed, tests_total, quality (JSON), score_total, score_breakdown (JSON), log_reference |
| similarity_flags | id, submission_a, submission_b, similarity, details (JSON), reviewed (boolean)                            |
| users            | id, email, password_hash, role (admin or reviewer)                                                        |
| audit_log        | id, user_id, action, target, created_at                                                                   |

Constraints:

- Unique (challenge_id, candidate_id, commit_sha) on submissions, for idempotency.
- Raw logs are stored outside the main tables (file storage or a size-limited column) and truncated to a safe maximum.
- Foreign keys everywhere; indexes on status, challenge_id and score for dashboard queries.

## 9. Sandbox and security model

### 9.1 Threat model

| Threat                         | Example                                             | Mitigation                                                                                                       |
| ------------------------------ | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Data theft                     | Candidate code reads environment variables or files | No secrets in the sandbox; clean environment; nothing mounted except the code                                    |
| Network abuse                  | Calls internal services or attacks third parties    | Network disabled while running tests                                                                             |
| Resource exhaustion            | Infinite loop, fork bomb, memory hog                | CPU, memory, process and time limits; the container is killed on timeout                                         |
| Sandbox escape                 | Exploits the container runtime                      | Non-root user, dropped capabilities, no privileged mode, read-only root filesystem, dedicated worker host        |
| Malicious dependency           | Install script runs hostile code                    | Install phase is isolated and limited; allowlist or mirror for packages; install scripts disabled where possible |
| Fake webhooks                  | Attacker triggers jobs                              | HMAC signature verification with constant-time comparison on the raw body                                        |
| Token leakage                  | GitHub token logged or exposed                      | Short-lived installation tokens, never written to logs, never passed into the sandbox                            |
| Test tampering                 | Candidate edits the test suite                      | The test suite lives outside the candidate repository and is injected at run time                                |
| Log injection and giant output | Candidate prints huge or crafted output             | Output size limit, escaping when rendering in the dashboard                                                      |

### 9.2 Sandbox controls

- Fresh container per run from a pinned base image; destroyed afterwards.
- No network during the test phase.
- CPU and memory limits, a process limit and a wall-clock timeout.
- Non-root user, all Linux capabilities dropped, no new privileges.
- Read-only root filesystem with a small writable temporary directory.
- No access to the Docker socket from inside the sandbox.

### 9.3 Two-phase execution

Tests need dependencies, which need the network. The run is split in two:

1. **Install phase:** limited network access (package registry only, through a mirror or allowlist), strict time limit, output captured.
2. **Test phase:** no network, the dependencies from phase 1 mounted, strict limits.

### 9.4 Worker host

A worker that controls Docker effectively has high privileges on its host. Therefore:

- Run workers on a dedicated VM that holds no other data or secrets.
- Prefer rootless Docker or a restricted Docker API proxy.
- Keep the worker host separate from the database host where possible.

### 9.5 Residual risk

Container isolation is strong but not perfect: a kernel or runtime vulnerability could allow escape. Stronger isolation (gVisor, Firecracker microVMs) is a documented future improvement. This limitation must be stated clearly in the README and accepted by the team before the system runs real candidate code.

### 9.6 Webhook and API security

- Verify the signature on the raw request body before parsing.
- Use the delivery ID to reject replays.
- Reviewer authentication with short-lived JWT, role-based access control, rate limiting on login and webhook endpoints.
- Secrets only through environment variables or a secret manager; never in the repository.

## 10. Runner plugin interface

```ts
interface ChallengeRunner {
  id: string; // for example 'node-crud'
  baseImage: string; // pinned Docker image
  limits: SandboxLimits; // cpu, memory, pids, timeouts
  install(ctx: RunContext): Promise<StepResult>;
  runTests(ctx: RunContext): Promise<TestResult>;
  analyze(ctx: RunContext): Promise<QualityResult>;
}
```

The core engine only knows this interface. A new challenge type means a new runner module plus a test suite, with no changes to the queue, scoring engine or dashboard.

## 11. Scoring model

| Category               | Default weight | Measured by                                                  |
| ---------------------- | -------------- | ------------------------------------------------------------ |
| Functional tests       | 50%            | Passed tests divided by total tests                          |
| Code quality           | 20%            | Lint errors, complexity, duplication                         |
| Requirements checklist | 15%            | Required features and endpoints present                      |
| Repository hygiene     | 10%            | Commit message quality, no committed dependencies or secrets |
| Documentation          | 5%             | README with setup and run instructions                       |

Rules:

- Weights are configurable per challenge.
- Each category produces a 0-100 sub-score and a list of findings that explain it.
- A run that times out or crashes receives status timed_out or error. The score is not silently set to zero; the dashboard shows the reason.
- Flaky results: a failed test run is repeated once and both outcomes are stored.
- A reviewer can add a manual note or adjustment. The automated score and the adjustment are both visible.
- The dashboard states that the score is advisory.

## 12. Plagiarism and similarity detection

Pipeline (version 1):

1. Collect source files for the challenge language; exclude files that come from the starter template.
2. Normalize: remove comments and whitespace, replace identifiers with placeholders.
3. Tokenize and build k-gram fingerprints.
4. Select representative fingerprints with winnowing.
5. Compare against earlier submissions for the same challenge and compute a similarity score.
6. Store a flag when similarity passes a configurable threshold.

Limitations to document:

- Small tasks often have similar legitimate solutions, so a flag is a prompt for human review, never proof.
- Version 2 can compare syntax trees (AST) to resist renamed variables and reordered functions.

## 13. Reliability and failure handling

| Situation                       | Handling                                                                         |
| ------------------------------- | -------------------------------------------------------------------------------- |
| Duplicate webhook               | Idempotency key; second event is ignored                                         |
| Worker dies mid-job             | Job lock expires and the job is retried; stale-run detector marks abandoned runs |
| Candidate code loops forever    | Timeout, container killed, status timed_out                                      |
| Out-of-memory or crash          | Exit code captured, status error with reason                                     |
| Repository too large            | Size limit checked before cloning                                                |
| GitHub API rate limit or outage | Exponential backoff with a retry limit                                           |
| Flaky test result               | One automatic re-run, both results stored                                        |
| Scoring bug found later         | Raw logs and results are kept, so runs can be re-graded                          |
| Queue backlog                   | Visible queue depth metric; workers can be scaled out                            |

## 14. API outline

| Method and path                      | Purpose                                                        |
| ------------------------------------ | -------------------------------------------------------------- |
| POST /webhooks/github                | Webhook intake (signature required)                            |
| POST /auth/login                     | Reviewer login                                                 |
| GET /submissions                     | List with filters (challenge, status, score range) and sorting |
| GET /submissions/:id                 | Detail: runs, results, breakdown, flags                        |
| POST /submissions/:id/regrade        | Enqueue a new run                                              |
| GET /submissions/compare             | Compare two submissions                                        |
| GET /challenges and POST /challenges | Manage challenges (admin)                                      |
| GET /similarity/flags                | List flags; mark as reviewed                                   |
| GET /health                          | Liveness and readiness                                         |

## 15. Observability

- Structured JSON logs that always include submission_id, run_id and challenge.
- Metrics: queue depth, job duration, success and failure counts by reason, sandbox timeouts, GitHub API errors.
- Health checks for the API, database and Redis.
- An audit log for reviewer actions (re-grade, adjustments, flag reviews).

## 16. Privacy and fairness

- Store only what is needed: GitHub username, submission data, results. Contact details only if the existing hiring process already requires them.
- Role-based access: only reviewers and admins see candidate data.
- Proposed retention: delete candidate submissions and results after a fixed period (to be agreed, for example 90 days).
- The score is advisory. Humans make hiring decisions.
- Failures caused by the environment (timeouts, install problems) are shown as such and are not counted against the candidate without review.
- Never use candidate code or data outside this system, and never publish it.

## 17. Testing strategy

| Level                  | What is tested                                                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit                   | Scoring math, signature verification, similarity calculation, config validation                                                              |
| Integration            | API, database and queue together using Docker Compose                                                                                        |
| Sandbox security suite | Sample hostile submissions: infinite loop, memory bomb, fork bomb, attempts to read files and environment variables, network access attempts |
| Sample submissions     | Perfect, partial, crashing, and near-duplicate solutions with known expected scores                                                          |
| End to end             | Open a pull request on a test repository and verify the comment, status and dashboard entry                                                  |
| Load                   | A burst of 30 submissions processed correctly                                                                                                |

CI runs lint, type checks, unit and integration tests on every pull request. The sandbox security suite runs on a schedule and on changes to the sandbox code.

## 18. Technology choices and alternatives

| Decision      | Choice                 | Alternatives                                | Reason                                                                     |
| ------------- | ---------------------- | ------------------------------------------- | -------------------------------------------------------------------------- |
| Language      | TypeScript on Node.js  | Python, Go                                  | Team and author familiarity, one language across API, worker and dashboard |
| API framework | Express                | Fastify, NestJS                             | Familiarity; simple and widely understood                                  |
| Queue         | BullMQ on Redis        | RabbitMQ, SQS, database-backed queue        | Mature for Node, retries and delays built in, simple to run                |
| Database      | PostgreSQL with Prisma | MongoDB, SQLite                             | Relational data with constraints and reporting queries                     |
| Sandbox       | Docker (dockerode)     | gVisor, Firecracker, remote runner services | Practical for a first version; stronger isolation can be added later       |
| Dashboard     | Next.js                | React with Vite                             | Already used on the team; server rendering and routing included            |
| CI            | GitHub Actions         | Other CI services                           | Repositories already live on GitHub                                        |

Each row with a real trade-off gets an ADR (section 22).

## 19. Delivery plan

| Phase | Result                                               |
| ----- | ---------------------------------------------------- |
| 0     | Repository, issues, milestones, this design document |
| 1     | Monorepo foundation, Docker Compose, CI              |
| 2     | Database schema and migrations                       |
| 3     | Reviewer authentication and roles                    |
| 4     | GitHub App and verified webhook intake               |
| 5     | Queue, worker, idempotency, retries                  |
| 6     | Sandbox runner with limits                           |
| 7     | Node CRUD runner and test harness                    |
| 8     | Scoring engine                                       |
| 9     | Pull request comment and commit status               |
| 10    | Static quality analysis                              |
| 11    | Dashboard                                            |
| 12    | Similarity detection                                 |
| 13    | Second runner (React or Go)                          |
| 14    | Reliability: stale-run detection, re-grade, backoff  |
| 15    | Security hardening, documentation, demo              |

The first demonstrable milestone is the end of phase 9: open a pull request and receive a graded report.

## 20. Risks and mitigations

| Risk                                                      | Impact               | Mitigation                                                                       |
| --------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------- |
| The team does not actually need this                      | Wasted effort        | Verify assumptions A1 and A2 before building much                                |
| Sandbox escape                                            | High                 | Dedicated worker VM, hardening, documented residual risk, adversarial test suite |
| Scope too large for one developer                         | Delays               | Strict phase order; the demo exists after phase 9                                |
| Scores seen as unfair                                     | Reputation and trust | Explainable breakdown, advisory label, human override                            |
| Candidate privacy concerns                                | Legal and trust      | Data minimization, retention limit, access control                               |
| Test suite does not match the real challenge requirements | Wrong scores         | Derive tests from the challenge README and have a challenge author review them   |
| Dependency installs fail in the sandbox                   | False failures       | Pre-built base images, package mirror, clear environment-failure status          |

## 21. Open questions

1. Is manual review of challenge submissions currently a pain point? How many submissions per month?
2. Which challenges are active and worth supporting first?
3. Where can workers run safely (a dedicated VM)?
4. Who owns the official test suites for each challenge?
5. What data about candidates may be stored, and for how long?
6. Should results be visible to candidates, or only to reviewers?
7. Should the grader integrate with the existing applicant tracking system later?

## 22. Decision records to write

- ADR-001: Monorepo with npm workspaces
- ADR-002: Docker as the sandbox, and the stronger isolation we deferred
- ADR-003: BullMQ and Redis for job processing
- ADR-004: Two-phase execution (install, then offline test run)
- ADR-005: Test suites kept outside candidate repositories
- ADR-006: Advisory scoring and human override
- ADR-007: Similarity detection by winnowing fingerprints first, AST later

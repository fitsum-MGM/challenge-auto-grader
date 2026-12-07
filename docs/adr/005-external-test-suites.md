# ADR-005: Test Suites Kept Outside Candidate Repositories

Status: Accepted

## Context

If grading test suites live inside the candidate's repository, a candidate can modify tests, mock assertions, or tamper with test configuration to achieve a passing score.

## Decision

Store official test suites and grading harnesses outside candidate repositories (inside `challenges/<challenge>/harness` or runner-injected test files), and mount the candidate workspace read-only (`--mount type=bind,...,readonly`) during execution.

## Consequences

- Candidate PRs cannot alter evaluation assertions or harness scoring logic.
- Challenge authors maintain official tests centrally in this repository and inject or mount them at runtime.

## Deferred Alternatives

- **Running `npm test` / `go test` on repository-supplied tests:** Rejected because candidate-controlled test files are untrusted and easily gamed.
- **Checksum-verifying test files inside candidate repos:** Rejected as brittle across rebases, formatting changes, and git history rewrites.

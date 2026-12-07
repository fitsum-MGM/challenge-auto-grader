# ADR-004: Two-Phase Execution (Install, Then Offline Test Run)

Status: Accepted

## Context

Language ecosystems such as Go (`go mod download`) require network access to fetch dependencies when modules are not pre-baked, whereas executing candidate tests with network access enabled allows data exfiltration, SSRF, or flaky external calls.

## Decision

Separate dependency acquisition from test execution:

1. **Dependency phase:** Either use a pre-baked read-only dependency image (`node-crud` with `grader-node-crud-deps:1`) or run an isolated install step (`go mod download` with `GOPROXY` allowlisted into `/tmp/gomodcache`) before testing.
2. **Test phase:** Execute tests strictly offline with `--network none` (and `GOPROXY=off` for Go) so candidate code has zero external network access.

## Consequences

- Eliminates outbound network exfiltration during test execution and prevents tests from depending on external endpoints.
- Requires pre-building challenge dependency images (`npm run challenge:build:node-crud`) or tolerating bounded install timeouts for Go modules.

## Deferred Alternatives

- **Single-phase online execution:** Rejected because running untrusted test code with outbound network access violates isolation guarantees.
- **Full offline vendor mirror for all languages:** Deferred until additional language runners require air-gapped dependency proxies.
